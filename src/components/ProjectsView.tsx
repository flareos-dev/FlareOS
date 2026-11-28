import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  FileCode2,
  FolderPlus,
  Lock,
  Plus,
  Save,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type {
  CloudflareAccount,
  ProjectBinding,
  ProjectFile,
  Role,
  WorkerProject,
} from '../types/api';

interface ProjectsViewProps {
  projects: WorkerProject[];
  accounts: CloudflareAccount[];
  userRole: Role;
  onRefresh: () => Promise<void>;
  onNavigateToDeploy: (projectId: string) => void;
}

export function ProjectsView({
  projects,
  accounts,
  userRole,
  onRefresh,
  onNavigateToDeploy,
}: ProjectsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(projects[0]?.id || null);
  const [detail, setDetail] = useState<{
    project: WorkerProject;
    files: ProjectFile[];
    bindings: ProjectBinding[];
  } | null>(null);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [editorText, setEditorText] = useState('');
  const [subTab, setSubTab] = useState<'code' | 'bindings' | 'settings'>('code');

  // Modals & forms
  const [createOpen, setCreateOpen] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjDesc, setNewProjDesc] = useState('');
  const [newProjMain, setNewProjMain] = useState('src/index.ts');
  const [newProjCompatDate, setNewProjCompatDate] = useState('2026-01-01');

  const [newFilePath, setNewFilePath] = useState('');
  const [addingFile, setAddingFile] = useState(false);

  // Binding form
  const [bEnv, setBEnv] = useState('production');
  const [bAccountId, setBAccountId] = useState('');
  const [bType, setBType] = useState<ProjectBinding['binding_type']>('plain_text');
  const [bName, setBName] = useState('');
  const [bValue, setBValue] = useState('');
  const [bResourceId, setBResourceId] = useState('');
  const [bApproved, setBApproved] = useState(false);

  // Project settings form
  const [sMainModule, setSMainModule] = useState('');
  const [sCompatDate, setSCompatDate] = useState('');
  const [sCompatFlags, setSCompatFlags] = useState('');
  const [sObs, setSObs] = useState(true);

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [validationResult, setValidationResult] = useState<{
    valid: boolean;
    errors: string[];
    warnings: string[];
  } | null>(null);

  const canModify = userRole !== 'viewer';
  const canDelete = userRole === 'org_admin' || userRole === 'super_admin';

  const loadProjectDetail = async (id: string) => {
    const res = await apiFetch<{
      project: WorkerProject;
      files: ProjectFile[];
      bindings: ProjectBinding[];
    }>(`/api/projects/${id}`);
    setDetail(res);
    setSMainModule(res.project.main_module);
    setSCompatDate(res.project.compatibility_date);
    setSCompatFlags((res.project.compatibilityFlags || []).join(', '));
    setSObs(res.project.observabilityEnabled);
    if (res.files.length > 0) {
      const target = res.files.find((f) => f.file_path === res.project.main_module) || res.files[0];
      setActiveFileId(target.id);
      setEditorText(target.content_text || '');
    } else {
      setActiveFileId(null);
      setEditorText('');
    }
  };

  useEffect(() => {
    if (!selectedId && projects.length > 0) {
      setSelectedId(projects[0].id);
    }
  }, [projects, selectedId]);

  useEffect(() => {
    if (selectedId) {
      loadProjectDetail(selectedId).catch((err) =>
        setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to load project' })
      );
    } else {
      setDetail(null);
    }
  }, [selectedId]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const res = await apiFetch<{ id: string }>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: newProjName,
          description: newProjDesc,
          mainModule: newProjMain,
          compatibilityDate: newProjCompatDate,
        }),
      });
      setCreateOpen(false);
      setNewProjName('');
      setNewProjDesc('');
      await onRefresh();
      setSelectedId(res.id);
      setFeedback({ type: 'success', message: 'Worker project created with starter module.' });
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Create project failed' });
    }
  };

  const handleSaveFile = async () => {
    if (!detail || !activeFileId) return;
    const file = detail.files.find((f) => f.id === activeFileId);
    if (!file) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}/files`, {
        method: 'POST',
        body: JSON.stringify({ filePath: file.file_path, contentText: editorText }),
      });
      setFeedback({ type: 'success', message: `Saved ${file.file_path}` });
      await loadProjectDetail(detail.project.id);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to save file' });
    }
  };

  const handleAddFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !newFilePath.trim()) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}/files`, {
        method: 'POST',
        body: JSON.stringify({
          filePath: newFilePath.trim(),
          contentText: `// Module ${newFilePath.trim()}\nexport function helper() {\n  return true;\n}\n`,
        }),
      });
      setNewFilePath('');
      setAddingFile(false);
      await loadProjectDetail(detail.project.id);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to create file' });
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    if (!detail) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}/files/${fileId}`, { method: 'DELETE' });
      await loadProjectDetail(detail.project.id);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to delete file' });
    }
  };

  const handleZipUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !detail) return;
    const form = new FormData();
    form.append('archive', file);
    try {
      const res = await apiFetch<{ importedCount: number }>(`/api/projects/${detail.project.id}/files`, {
        method: 'POST',
        body: form,
      });
      setFeedback({ type: 'success', message: `Imported ${res.importedCount} module(s) from ZIP package.` });
      await loadProjectDetail(detail.project.id);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'ZIP upload rejected' });
    } finally {
      e.target.value = '';
    }
  };

  const handleValidate = async () => {
    if (!detail) return;
    try {
      const res = await apiFetch<{ valid: boolean; errors: string[]; warnings: string[] }>(
        `/api/projects/${detail.project.id}/validate`,
        { method: 'POST' }
      );
      setValidationResult(res);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Validation failed' });
    }
  };

  const handleCreateSnapshot = async () => {
    if (!detail) return;
    try {
      const res = await apiFetch<{ revisionNumber: number }>(`/api/projects/${detail.project.id}/revisions`, {
        method: 'POST',
        body: JSON.stringify({ message: `Manual snapshot (${detail.files.length} files)` }),
      });
      setFeedback({
        type: 'success',
        message: `Created immutable R2 snapshot Revision #${res.revisionNumber}.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Snapshot creation failed' });
    }
  };

  const handleSaveBinding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}/bindings`, {
        method: 'POST',
        body: JSON.stringify({
          environmentName: bEnv,
          cloudflareAccountId: bAccountId || null,
          bindingType: bType,
          bindingName: bName.trim(),
          value: bValue || undefined,
          resourceId: bResourceId || undefined,
          approved: bApproved,
        }),
      });
      setBName('');
      setBValue('');
      setBResourceId('');
      setBApproved(false);
      setFeedback({
        type: 'success',
        message: bType === 'secret_text' ? 'Secret encrypted and stored (masked from view).' : 'Binding saved.',
      });
      await loadProjectDetail(detail.project.id);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to save binding' });
    }
  };

  const handleDeleteBinding = async (bindingId: string) => {
    if (!detail) return;
    await apiFetch(`/api/projects/${detail.project.id}/bindings/${bindingId}`, { method: 'DELETE' });
    await loadProjectDetail(detail.project.id);
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          mainModule: sMainModule.trim(),
          compatibilityDate: sCompatDate,
          compatibilityFlags: sCompatFlags
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          observabilityEnabled: sObs,
        }),
      });
      setFeedback({ type: 'success', message: 'Project runtime configuration updated.' });
      await onRefresh();
      await loadProjectDetail(detail.project.id);
    } catch (err) {
      setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to update settings' });
    }
  };

  const handleDeleteProject = async () => {
    if (!detail) return;
    await apiFetch(`/api/projects/${detail.project.id}`, { method: 'DELETE' });
    setSelectedId(null);
    setDetail(null);
    await onRefresh();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Worker Projects
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Manage multi-module JS/TS source packages, ZIP archives, bindings, encrypted secrets, and R2 snapshots.
          </p>
        </div>
        {canModify && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-orange-600 hover:bg-orange-700 text-white whitespace-nowrap"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            <span>New Worker Project</span>
          </button>
        )}
      </div>

      {feedback && (
        <div
          className={`p-3 rounded-md border text-xs flex items-center justify-between ${
            feedback.type === 'success'
              ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300'
              : 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-300'
          }`}
        >
          <span>{feedback.message}</span>
          <button type="button" onClick={() => setFeedback(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Project Selector List */}
        <div className="lg:col-span-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300">
            Projects ({projects.length})
          </div>
          {projects.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No projects yet. Create a project to start editing Worker modules.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(p.id);
                    setValidationResult(null);
                  }}
                  className={`w-full text-left px-4 py-3 transition-colors ${
                    selectedId === p.id
                      ? 'bg-orange-50 dark:bg-orange-950/30 text-orange-700 dark:text-orange-300'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 text-slate-800 dark:text-slate-200'
                  }`}
                >
                  <div className="text-xs font-semibold truncate">{p.name}</div>
                  <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                    {p.main_module} · {p.file_count ?? 0} file(s)
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Project Workspace */}
        <div className="lg:col-span-9">
          {!detail ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-12 text-center text-xs text-slate-500">
              Select or create a Worker project to manage source files, bindings, and deployments.
            </div>
          ) : (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    {detail.project.name}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                    {detail.project.main_module} · compat {detail.project.compatibility_date}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleValidate}
                    className="px-3 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Validate Source
                  </button>
                  {canModify && (
                    <button
                      type="button"
                      onClick={handleCreateSnapshot}
                      className="px-3 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      Save R2 Snapshot
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onNavigateToDeploy(detail.project.id)}
                    className="px-3.5 py-1.5 text-xs font-medium rounded bg-orange-600 hover:bg-orange-700 text-white"
                  >
                    Deploy Project
                  </button>
                </div>
              </div>

              {validationResult && (
                <div
                  className={`mx-5 mt-4 p-3 rounded-md border text-xs ${
                    validationResult.valid
                      ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                      : 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-300'
                  }`}
                >
                  <div className="font-semibold flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>
                      {validationResult.valid ? 'Source validation passed' : 'Source validation failed'}
                    </span>
                  </div>
                  {validationResult.errors.map((e, i) => (
                    <div key={i} className="mt-1">
                      Error: {e}
                    </div>
                  ))}
                  {validationResult.warnings.map((w, i) => (
                    <div key={i} className="mt-1 text-amber-700 dark:text-amber-300">
                      Warning: {w}
                    </div>
                  ))}
                </div>
              )}

              {/* Sub-navigation Tabs */}
              <div className="px-5 pt-3 border-b border-slate-200 dark:border-slate-800 flex items-center gap-6 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setSubTab('code')}
                  className={`pb-2.5 border-b-2 transition-colors ${
                    subTab === 'code'
                      ? 'border-orange-600 text-orange-600 dark:text-orange-400'
                      : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Modules & Files ({detail.files.length})
                </button>
                <button
                  type="button"
                  onClick={() => setSubTab('bindings')}
                  className={`pb-2.5 border-b-2 transition-colors ${
                    subTab === 'bindings'
                      ? 'border-orange-600 text-orange-600 dark:text-orange-400'
                      : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Bindings & Secrets ({detail.bindings.length})
                </button>
                <button
                  type="button"
                  onClick={() => setSubTab('settings')}
                  className={`pb-2.5 border-b-2 transition-colors ${
                    subTab === 'settings'
                      ? 'border-orange-600 text-orange-600 dark:text-orange-400'
                      : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Runtime Configuration
                </button>
              </div>

              {subTab === 'code' && (
                <div className="grid grid-cols-1 md:grid-cols-12 min-h-[420px]">
                  <div className="md:col-span-4 border-r border-slate-200 dark:border-slate-800 p-3 space-y-3">
                    {canModify && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setAddingFile((v) => !v)}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add File</span>
                        </button>
                        <label className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                          <Upload className="w-3.5 h-3.5" />
                          <span>ZIP Upload</span>
                          <input type="file" accept=".zip" onChange={handleZipUpload} className="hidden" />
                        </label>
                      </div>
                    )}

                    {addingFile && (
                      <form onSubmit={handleAddFile} className="flex gap-1.5">
                        <input
                          type="text"
                          required
                          value={newFilePath}
                          onChange={(e) => setNewFilePath(e.target.value)}
                          placeholder="src/utils.ts"
                          className="flex-1 px-2.5 py-1.5 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                        />
                        <button
                          type="submit"
                          className="px-2.5 py-1.5 text-xs font-medium rounded bg-orange-600 text-white"
                        >
                          Add
                        </button>
                      </form>
                    )}

                    <div className="space-y-1">
                      {detail.files.map((f) => (
                        <div
                          key={f.id}
                          className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded text-xs cursor-pointer ${
                            activeFileId === f.id
                              ? 'bg-slate-100 dark:bg-slate-800 font-medium text-slate-900 dark:text-white'
                              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                          }`}
                          onClick={() => {
                            setActiveFileId(f.id);
                            setEditorText(f.content_text || '');
                          }}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <FileCode2 className="w-3.5 h-3.5 shrink-0" />
                            <span className="font-mono truncate">{f.file_path}</span>
                          </div>
                          {canModify && detail.files.length > 1 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteFile(f.id);
                              }}
                              className="text-slate-400 hover:text-red-500"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="md:col-span-8 flex flex-col">
                    {activeFileId ? (
                      <>
                        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                          <span className="font-mono text-slate-600 dark:text-slate-300">
                            {detail.files.find((f) => f.id === activeFileId)?.file_path}
                          </span>
                          {canModify && (
                            <button
                              type="button"
                              onClick={handleSaveFile}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-medium"
                            >
                              <Save className="w-3 h-3" />
                              <span>Save File</span>
                            </button>
                          )}
                        </div>
                        <textarea
                          value={editorText}
                          onChange={(e) => setEditorText(e.target.value)}
                          readOnly={!canModify}
                          spellCheck={false}
                          className="flex-1 min-h-[360px] p-4 font-mono text-xs leading-relaxed bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none resize-none"
                        />
                      </>
                    ) : (
                      <div className="p-8 text-xs text-slate-500">Select a module file to view or edit.</div>
                    )}
                  </div>
                </div>
              )}

              {subTab === 'bindings' && (
                <div className="p-5 space-y-6">
                  {canModify && (
                    <form
                      onSubmit={handleSaveBinding}
                      className="p-4 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-3"
                    >
                      <div className="text-xs font-semibold text-slate-900 dark:text-white">
                        Add Environment Variable, Encrypted Secret, or Cloudflare Binding
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                        <select
                          value={bType}
                          onChange={(e) => setBType(e.target.value as ProjectBinding['binding_type'])}
                          className="px-2.5 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                        >
                          <option value="plain_text">Environment Variable</option>
                          <option value="secret_text">Encrypted Secret</option>
                          <option value="kv_namespace">KV Namespace</option>
                          <option value="r2_bucket">R2 Bucket</option>
                          <option value="d1">D1 Database</option>
                          <option value="durable_object_namespace">Durable Object</option>
                          <option value="service">Service Binding</option>
                          <option value="queue">Queue Producer</option>
                        </select>

                        <input
                          type="text"
                          required
                          value={bName}
                          onChange={(e) => setBName(e.target.value)}
                          placeholder="BINDING_NAME"
                          className="px-2.5 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                        />

                        <input
                          type="text"
                          value={bEnv}
                          onChange={(e) => setBEnv(e.target.value)}
                          placeholder="production"
                          className="px-2.5 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                        />

                        <select
                          value={bAccountId}
                          onChange={(e) => setBAccountId(e.target.value)}
                          className="px-2.5 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                        >
                          <option value="">All Accounts (Global)</option>
                          {accounts.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.accountName}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        {(bType === 'plain_text' || bType === 'secret_text') ? (
                          <input
                            type={bType === 'secret_text' ? 'password' : 'text'}
                            required
                            value={bValue}
                            onChange={(e) => setBValue(e.target.value)}
                            placeholder={
                              bType === 'secret_text'
                                ? 'Secret value (encrypted via AES-256-GCM; hidden after save)'
                                : 'Variable value'
                            }
                            className="px-2.5 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                          />
                        ) : (
                          <input
                            type="text"
                            required
                            value={bResourceId}
                            onChange={(e) => setBResourceId(e.target.value)}
                            placeholder="Resource ID / Bucket Name / Service Name"
                            className="px-2.5 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                          />
                        )}

                        {['kv_namespace', 'r2_bucket', 'd1'].includes(bType) && (
                          <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                            <input
                              type="checkbox"
                              checked={bApproved}
                              onChange={(e) => setBApproved(e.target.checked)}
                            />
                            <span>Approve binding this remote Cloudflare resource on deploy</span>
                          </label>
                        )}
                      </div>

                      <button
                        type="submit"
                        className="px-3.5 py-1.5 text-xs font-medium rounded bg-orange-600 hover:bg-orange-700 text-white"
                      >
                        Save Binding
                      </button>
                    </form>
                  )}

                  {detail.bindings.length === 0 ? (
                    <div className="text-center py-6 text-xs text-slate-500">
                      No environment variables, secrets, or bindings configured yet.
                    </div>
                  ) : (
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                          <th className="py-2 px-3">Name</th>
                          <th className="py-2 px-3">Type</th>
                          <th className="py-2 px-3">Environment</th>
                          <th className="py-2 px-3">Value / Resource</th>
                          <th className="py-2 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {detail.bindings.map((b) => (
                          <tr key={b.id}>
                            <td className="py-2.5 px-3 font-mono font-medium">{b.binding_name}</td>
                            <td className="py-2.5 px-3 font-mono text-slate-500">{b.binding_type}</td>
                            <td className="py-2.5 px-3">{b.environment_name}</td>
                            <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-300">
                              {b.isSecretConfigured ? (
                                <span className="inline-flex items-center gap-1 text-slate-500">
                                  <Lock className="w-3 h-3" />
                                  <span>Encrypted secret (redacted)</span>
                                </span>
                              ) : (
                                b.plain_value || b.resource_id || '—'
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right">
                              {canModify && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteBinding(b.id)}
                                  className="text-red-600 hover:underline"
                                >
                                  Remove
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {subTab === 'settings' && (
                <form onSubmit={handleSaveSettings} className="p-5 space-y-4 text-xs max-w-xl">
                  <div>
                    <label className="block font-medium mb-1">Main Entry Module</label>
                    <input
                      type="text"
                      value={sMainModule}
                      onChange={(e) => setSMainModule(e.target.value)}
                      className="w-full px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Compatibility Date</label>
                    <input
                      type="text"
                      value={sCompatDate}
                      onChange={(e) => setSCompatDate(e.target.value)}
                      className="w-full px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Compatibility Flags (comma-separated)</label>
                    <input
                      type="text"
                      value={sCompatFlags}
                      onChange={(e) => setSCompatFlags(e.target.value)}
                      placeholder="nodejs_compat"
                      className="w-full px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={sObs}
                      onChange={(e) => setSObs(e.target.checked)}
                    />
                    <span>Enable Cloudflare Workers Observability</span>
                  </label>
                  <div className="flex items-center justify-between pt-4 border-t border-slate-200 dark:border-slate-800">
                    {canModify && (
                      <button
                        type="submit"
                        className="px-4 py-2 rounded bg-orange-600 hover:bg-orange-700 text-white font-medium"
                      >
                        Save Configuration
                      </button>
                    )}
                    {canDelete && (
                      <button
                        type="button"
                        onClick={handleDeleteProject}
                        className="px-3 py-2 rounded border border-red-200 dark:border-red-900 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                      >
                        Delete Project
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Create Project Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Create Worker Project</h2>
              <button type="button" onClick={() => setCreateOpen(false)}>
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <form onSubmit={handleCreateProject} className="p-6 space-y-4 text-xs">
              <div>
                <label className="block font-medium mb-1">Project Name</label>
                <input
                  type="text"
                  required
                  value={newProjName}
                  onChange={(e) => setNewProjName(e.target.value)}
                  placeholder="edge-auth-proxy"
                  className="w-full px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Description</label>
                <input
                  type="text"
                  value={newProjDesc}
                  onChange={(e) => setNewProjDesc(e.target.value)}
                  placeholder="Multi-region edge router"
                  className="w-full px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Main Module</label>
                  <input
                    type="text"
                    required
                    value={newProjMain}
                    onChange={(e) => setNewProjMain(e.target.value)}
                    className="w-full px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Compatibility Date</label>
                  <input
                    type="text"
                    required
                    value={newProjCompatDate}
                    onChange={(e) => setNewProjCompatDate(e.target.value)}
                    className="w-full px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2 rounded border border-slate-200 dark:border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded bg-orange-600 hover:bg-orange-700 text-white font-medium"
                >
                  Create Project
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
