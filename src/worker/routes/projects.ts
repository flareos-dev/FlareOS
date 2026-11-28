import { Hono } from 'hono';
import JSZip from 'jszip';
import { z } from 'zod';
import { generateUuid, sha256Hex } from '../crypto';
import {
  MAX_UPLOAD_BYTES,
  authMiddleware,
  getClientIp,
  inferModuleContentType,
  recordAuditLog,
  requireRole,
  sanitizeModulePath,
} from '../security';
import {
  createProjectRevisionSnapshot,
  saveProjectBinding,
  validateProjectSource,
} from '../services/projects';
import type { AppVariables, WorkerEnv } from '../types';

const projectRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

const createProjectSchema = z.object({
  name: z.string().min(2).max(100),
  description: z.string().max(500).optional().default(''),
  mainModule: z.string().min(1).max(200).optional().default('src/index.ts'),
  compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().default('2026-01-01'),
  compatibilityFlags: z.array(z.string()).optional().default([]),
  observabilityEnabled: z.boolean().optional().default(true),
  initialCode: z.string().optional(),
});

const patchProjectSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  description: z.string().max(500).optional(),
  mainModule: z.string().min(1).max(200).optional(),
  compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  compatibilityFlags: z.array(z.string()).optional(),
  observabilityEnabled: z.boolean().optional(),
});

const upsertFileSchema = z.object({
  filePath: z.string().min(1).max(240),
  contentText: z.string().max(2 * 1024 * 1024),
  contentType: z.string().optional(),
});

const bindingSchema = z.object({
  environmentName: z.string().min(1).max(60).default('production'),
  cloudflareAccountId: z.string().nullable().optional(),
  bindingType: z.enum([
    'plain_text',
    'secret_text',
    'kv_namespace',
    'r2_bucket',
    'd1',
    'durable_object_namespace',
    'service',
    'queue',
  ]),
  bindingName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Binding name must be a valid JS identifier'),
  value: z.string().optional(),
  resourceId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  approved: z.boolean().optional().default(false),
});

function toSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'worker-project'
  );
}

projectRoutes.get('/api/projects', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const rows = await c.env.DB.prepare(
    `SELECT p.*,
      (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) AS file_count,
      (SELECT COUNT(*) FROM project_revisions r WHERE r.project_id = p.id) AS revision_count,
      (SELECT COUNT(*) FROM deployment_versions v WHERE v.project_id = p.id AND v.is_active = 1) AS active_target_count
     FROM worker_projects p
     WHERE p.organization_id = ?
     ORDER BY p.updated_at DESC`
  )
    .bind(auth.organizationId)
    .all<Record<string, unknown>>();

  return c.json({
    projects: rows.results.map((r) => ({
      ...r,
      compatibilityFlags: JSON.parse(String(r.compatibility_flags_json || '[]')),
      observabilityEnabled: r.observability_enabled === 1,
    })),
  });
});

projectRoutes.post('/api/projects', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const parsed = createProjectSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid project payload', issues: parsed.error.flatten() }, 400);
  }

  let mainModule: string;
  try {
    mainModule = sanitizeModulePath(parsed.data.mainModule);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid main module path' }, 400);
  }

  const projectId = generateUuid();
  const slug = `${toSlug(parsed.data.name)}-${projectId.slice(0, 4)}`;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO worker_projects (
      id, organization_id, name, slug, description, main_module,
      compatibility_date, compatibility_flags_json, observability_enabled,
      created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      projectId,
      auth.organizationId,
      parsed.data.name.trim(),
      slug,
      parsed.data.description,
      mainModule,
      parsed.data.compatibilityDate,
      JSON.stringify(parsed.data.compatibilityFlags),
      parsed.data.observabilityEnabled ? 1 : 0,
      auth.userId,
      now,
      now
    )
    .run();

  const starterCode =
    parsed.data.initialCode ||
    `export default {\n  async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {\n    const url = new URL(request.url);\n    return Response.json({\n      service: "${parsed.data.name.trim().replace(/"/g, '')}",\n      path: url.pathname,\n      timestamp: new Date().toISOString(),\n    });\n  },\n};\n`;

  const fileId = generateUuid();
  const r2Key = `orgs/${auth.organizationId}/projects/${projectId}/files/${mainModule}`;
  const sizeBytes = new TextEncoder().encode(starterCode).length;
  const checksum = sha256Hex(starterCode);

  await c.env.SOURCE_BUCKET.put(r2Key, starterCode, {
    httpMetadata: { contentType: inferModuleContentType(mainModule) },
  });

  await c.env.DB.prepare(
    `INSERT INTO project_files (
      id, organization_id, project_id, file_path, content_type,
      size_bytes, checksum_sha256, content_text, r2_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      fileId,
      auth.organizationId,
      projectId,
      mainModule,
      inferModuleContentType(mainModule),
      sizeBytes,
      checksum,
      starterCode,
      r2Key,
      now,
      now
    )
    .run();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'project.created',
    resourceType: 'worker_project',
    resourceId: projectId,
    status: 'success',
    ipAddress: getClientIp(c),
    details: { name: parsed.data.name, slug },
  });

  return c.json({ id: projectId, slug, name: parsed.data.name.trim(), mainModule }, 201);
});

projectRoutes.get('/api/projects/:id', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const project = await c.env.DB.prepare(
    `SELECT * FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<Record<string, unknown>>();

  if (!project) {
    return c.json({ error: 'Project not found' }, 404);
  }

  const files = await c.env.DB.prepare(
    `SELECT id, file_path, content_type, size_bytes, checksum_sha256, content_text, r2_key, updated_at
     FROM project_files WHERE project_id = ? AND organization_id = ? ORDER BY file_path ASC`
  )
    .bind(id, auth.organizationId)
    .all<Record<string, unknown>>();

  // Redact secret_text values — NEVER return secret plaintext after save!
  const bindings = await c.env.DB.prepare(
    `SELECT id, environment_name, cloudflare_account_id, binding_type, binding_name,
            CASE WHEN binding_type = 'secret_text' THEN NULL ELSE plain_value END AS plain_value,
            resource_id, metadata_json, requires_remote_approval, approved_at, updated_at
     FROM worker_bindings
     WHERE project_id = ? AND organization_id = ?
     ORDER BY environment_name ASC, binding_name ASC`
  )
    .bind(id, auth.organizationId)
    .all<Record<string, unknown>>();

  const configs = await c.env.DB.prepare(
    `SELECT * FROM worker_configurations WHERE project_id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .all<Record<string, unknown>>();

  return c.json({
    project: {
      ...project,
      compatibilityFlags: JSON.parse(String(project.compatibility_flags_json || '[]')),
      observabilityEnabled: project.observability_enabled === 1,
    },
    files: files.results,
    bindings: bindings.results.map((b) => ({
      ...b,
      isSecretConfigured: b.binding_type === 'secret_text',
      metadata: JSON.parse(String(b.metadata_json || '{}')),
    })),
    configurations: configs.results,
  });
});

projectRoutes.patch('/api/projects/:id', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<{ id: string }>();

  if (!existing) {
    return c.json({ error: 'Project not found' }, 404);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = patchProjectSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid update payload', issues: parsed.error.flatten() }, 400);
  }

  let mainModule: string | null = null;
  if (parsed.data.mainModule) {
    try {
      mainModule = sanitizeModulePath(parsed.data.mainModule);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid main module path' }, 400);
    }
  }

  await c.env.DB.prepare(
    `UPDATE worker_projects SET
      name = COALESCE(?, name),
      description = COALESCE(?, description),
      main_module = COALESCE(?, main_module),
      compatibility_date = COALESCE(?, compatibility_date),
      compatibility_flags_json = COALESCE(?, compatibility_flags_json),
      observability_enabled = COALESCE(?, observability_enabled),
      updated_at = ?
    WHERE id = ? AND organization_id = ?`
  )
    .bind(
      parsed.data.name?.trim() ?? null,
      parsed.data.description ?? null,
      mainModule,
      parsed.data.compatibilityDate ?? null,
      parsed.data.compatibilityFlags ? JSON.stringify(parsed.data.compatibilityFlags) : null,
      parsed.data.observabilityEnabled !== undefined ? (parsed.data.observabilityEnabled ? 1 : 0) : null,
      new Date().toISOString(),
      id,
      auth.organizationId
    )
    .run();

  return c.json({ success: true });
});

projectRoutes.delete('/api/projects/:id', authMiddleware(), requireRole('org_admin'), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const existing = await c.env.DB.prepare(
    `SELECT id, name FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(id, auth.organizationId)
    .first<{ id: string; name: string }>();

  if (!existing) {
    return c.json({ error: 'Project not found' }, 404);
  }

  await c.env.DB.prepare(`DELETE FROM worker_projects WHERE id = ? AND organization_id = ?`)
    .bind(id, auth.organizationId)
    .run();

  await recordAuditLog(c.env, {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    action: 'project.deleted',
    resourceType: 'worker_project',
    resourceId: id,
    status: 'success',
    ipAddress: getClientIp(c),
    details: { name: existing.name },
  });

  return c.json({ success: true });
});

projectRoutes.get('/api/projects/:id/files', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id');

  const files = await c.env.DB.prepare(
    `SELECT id, file_path, content_type, size_bytes, checksum_sha256, content_text, r2_key, updated_at
     FROM project_files
     WHERE project_id = ? AND organization_id = ?
     ORDER BY file_path ASC`
  )
    .bind(id, auth.organizationId)
    .all<Record<string, unknown>>();

  return c.json({ files: files.results });
});

projectRoutes.post('/api/projects/:id/files', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id');

  const project = await c.env.DB.prepare(
    `SELECT id FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(projectId, auth.organizationId)
    .first<{ id: string }>();

  if (!project) {
    return c.json({ error: 'Project not found' }, 404);
  }

  const contentTypeHeader = c.req.header('Content-Type') || '';
  const now = new Date().toISOString();

  // Support multipart ZIP archive upload
  if (contentTypeHeader.includes('multipart/form-data')) {
    const formData = await c.req.formData().catch(() => null);
    if (!formData) {
      return c.json({ error: 'Invalid multipart upload payload' }, 400);
    }

    const zipEntry = formData.get('archive');
    if (!(zipEntry instanceof File)) {
      return c.json({ error: 'Expected "archive" ZIP file in multipart upload' }, 400);
    }

    if (zipEntry.size > MAX_UPLOAD_BYTES) {
      return c.json({ error: `ZIP package exceeds max size limit (${MAX_UPLOAD_BYTES} bytes)` }, 413);
    }

    const buffer = await zipEntry.arrayBuffer();
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch {
      return c.json({ error: 'Uploaded file is not a valid ZIP archive' }, 400);
    }

    const importedFiles: Array<{ filePath: string; sizeBytes: number }> = [];
    let totalExtractedBytes = 0;

    for (const [entryName, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      if (entryName.startsWith('__MACOSX/') || entryName.endsWith('.DS_Store')) continue;

      let cleanPath: string;
      try {
        cleanPath = sanitizeModulePath(entryName);
      } catch (err) {
        return c.json(
          {
            error: `ZIP security check rejected entry "${entryName}": ${
              err instanceof Error ? err.message : 'unsafe path'
            }`,
          },
          400
        );
      }

      const text = await entry.async('string');
      const sizeBytes = new TextEncoder().encode(text).length;
      totalExtractedBytes += sizeBytes;
      if (totalExtractedBytes > MAX_UPLOAD_BYTES) {
        return c.json({ error: 'Extracted ZIP contents exceed 10 MB limit' }, 413);
      }

      const r2Key = `orgs/${auth.organizationId}/projects/${projectId}/files/${cleanPath}`;
      const mime = inferModuleContentType(cleanPath);
      await c.env.SOURCE_BUCKET.put(r2Key, text, { httpMetadata: { contentType: mime } });

      const existingFile = await c.env.DB.prepare(
        `SELECT id FROM project_files WHERE project_id = ? AND file_path = ?`
      )
        .bind(projectId, cleanPath)
        .first<{ id: string }>();

      const checksum = sha256Hex(text);
      if (existingFile) {
        await c.env.DB.prepare(
          `UPDATE project_files SET content_type = ?, size_bytes = ?, checksum_sha256 = ?, content_text = ?, r2_key = ?, updated_at = ? WHERE id = ?`
        )
          .bind(mime, sizeBytes, checksum, text, r2Key, now, existingFile.id)
          .run();
      } else {
        await c.env.DB.prepare(
          `INSERT INTO project_files (id, organization_id, project_id, file_path, content_type, size_bytes, checksum_sha256, content_text, r2_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(generateUuid(), auth.organizationId, projectId, cleanPath, mime, sizeBytes, checksum, text, r2Key, now, now)
          .run();
      }

      importedFiles.push({ filePath: cleanPath, sizeBytes });
    }

    if (importedFiles.length === 0) {
      return c.json({ error: 'ZIP archive contained no supported module files' }, 400);
    }

    await c.env.DB.prepare(`UPDATE worker_projects SET updated_at = ? WHERE id = ?`)
      .bind(now, projectId)
      .run();

    return c.json({ importedCount: importedFiles.length, files: importedFiles }, 201);
  }

  // JSON single/multi-file upsert
  const body = await c.req.json().catch(() => null);
  const parsed = upsertFileSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid file payload', issues: parsed.error.flatten() }, 400);
  }

  let cleanPath: string;
  try {
    cleanPath = sanitizeModulePath(parsed.data.filePath);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid file path' }, 400);
  }

  const sizeBytes = new TextEncoder().encode(parsed.data.contentText).length;
  const checksum = sha256Hex(parsed.data.contentText);
  const mime = parsed.data.contentType || inferModuleContentType(cleanPath);
  const r2Key = `orgs/${auth.organizationId}/projects/${projectId}/files/${cleanPath}`;

  await c.env.SOURCE_BUCKET.put(r2Key, parsed.data.contentText, { httpMetadata: { contentType: mime } });

  const existing = await c.env.DB.prepare(
    `SELECT id FROM project_files WHERE project_id = ? AND file_path = ?`
  )
    .bind(projectId, cleanPath)
    .first<{ id: string }>();

  let fileId: string;
  if (existing) {
    fileId = existing.id;
    await c.env.DB.prepare(
      `UPDATE project_files SET content_type = ?, size_bytes = ?, checksum_sha256 = ?, content_text = ?, r2_key = ?, updated_at = ? WHERE id = ?`
    )
      .bind(mime, sizeBytes, checksum, parsed.data.contentText, r2Key, now, fileId)
      .run();
  } else {
    fileId = generateUuid();
    await c.env.DB.prepare(
      `INSERT INTO project_files (id, organization_id, project_id, file_path, content_type, size_bytes, checksum_sha256, content_text, r2_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        fileId,
        auth.organizationId,
        projectId,
        cleanPath,
        mime,
        sizeBytes,
        checksum,
        parsed.data.contentText,
        r2Key,
        now,
        now
      )
      .run();
  }

  await c.env.DB.prepare(`UPDATE worker_projects SET updated_at = ? WHERE id = ?`)
    .bind(now, projectId)
    .run();

  return c.json({ id: fileId, filePath: cleanPath, sizeBytes, checksum }, 201);
});

projectRoutes.delete('/api/projects/:id/files/:fileId', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id');
  const fileId = c.req.param('fileId');

  const fileRow = await c.env.DB.prepare(
    `SELECT id, r2_key FROM project_files WHERE id = ? AND project_id = ? AND organization_id = ?`
  )
    .bind(fileId, projectId, auth.organizationId)
    .first<{ id: string; r2_key: string | null }>();

  if (!fileRow) {
    return c.json({ error: 'Project file not found' }, 404);
  }

  if (fileRow.r2_key) {
    await c.env.SOURCE_BUCKET.delete(fileRow.r2_key).catch(() => undefined);
  }

  await c.env.DB.prepare(`DELETE FROM project_files WHERE id = ? AND organization_id = ?`)
    .bind(fileId, auth.organizationId)
    .run();

  return c.json({ success: true });
});

projectRoutes.post('/api/projects/:id/validate', authMiddleware(), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id');

  const project = await c.env.DB.prepare(
    `SELECT main_module FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(projectId, auth.organizationId)
    .first<{ main_module: string }>();

  if (!project) {
    return c.json({ error: 'Project not found' }, 404);
  }

  const files = await c.env.DB.prepare(
    `SELECT file_path, content_text FROM project_files WHERE project_id = ? AND organization_id = ?`
  )
    .bind(projectId, auth.organizationId)
    .all<{ file_path: string; content_text: string | null }>();

  const result = validateProjectSource(
    project.main_module,
    files.results.map((f) => ({ filePath: f.file_path, contentText: f.content_text || '' }))
  );

  return c.json(result);
});

projectRoutes.post('/api/projects/:id/revisions', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id') || '';
  const body = await c.req.json().catch(() => ({}));
  const message = typeof body?.message === 'string' ? body.message : undefined;

  try {
    const rev = await createProjectRevisionSnapshot(c.env, {
      organizationId: auth.organizationId,
      projectId,
      userId: auth.userId,
      message,
    });
    return c.json(rev, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to create revision' }, 400);
  }
});

projectRoutes.post('/api/projects/:id/bindings', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id') || '';
  const project = await c.env.DB.prepare(
    `SELECT id FROM worker_projects WHERE id = ? AND organization_id = ?`
  )
    .bind(projectId, auth.organizationId)
    .first<{ id: string }>();

  if (!project) {
    return c.json({ error: 'Project not found' }, 404);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = bindingSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid binding specification', issues: parsed.error.flatten() }, 400);
  }

  if (
    ['kv_namespace', 'r2_bucket', 'd1'].includes(parsed.data.bindingType) &&
    !parsed.data.approved
  ) {
    return c.json(
      {
        error:
          'Explicit approval is required before associating KV, R2, or D1 bindings with remote deployment targets.',
      },
      400
    );
  }

  try {
    const res = await saveProjectBinding(c.env, {
      organizationId: auth.organizationId,
      projectId,
      ...parsed.data,
    });

    await recordAuditLog(c.env, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      action: 'project.binding_saved',
      resourceType: 'worker_binding',
      resourceId: res.id,
      status: 'success',
      ipAddress: getClientIp(c),
      details: {
        projectId,
        bindingType: parsed.data.bindingType,
        bindingName: parsed.data.bindingName,
        environmentName: parsed.data.environmentName,
      },
    });

    return c.json({ id: res.id, bindingName: parsed.data.bindingName }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to save binding' }, 400);
  }
});

projectRoutes.delete('/api/projects/:id/bindings/:bindingId', authMiddleware(), requireRole('developer'), async (c) => {
  const auth = c.get('auth');
  const projectId = c.req.param('id');
  const bindingId = c.req.param('bindingId');

  await c.env.DB.prepare(
    `DELETE FROM worker_bindings WHERE id = ? AND project_id = ? AND organization_id = ?`
  )
    .bind(bindingId, projectId, auth.organizationId)
    .run();

  return c.json({ success: true });
});

export { projectRoutes };
