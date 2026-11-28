import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Clock,
  Loader2,
  RefreshCw,
} from 'lucide-react';

interface StatusIndicatorProps {
  status: string;
}

export function StatusIndicator({ status }: StatusIndicatorProps) {
  const normalized = status.toLowerCase();

  if (normalized === 'connected' || normalized === 'success' || normalized === 'active' || normalized === 'healthy') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>{status}</span>
      </span>
    );
  }

  if (normalized === 'failed' || normalized === 'error' || normalized === 'failure' || normalized === 'denied' || normalized === 'unhealthy') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 whitespace-nowrap">
        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
        <span>{status}</span>
      </span>
    );
  }

  if (
    normalized === 'running' ||
    normalized === 'validating' ||
    normalized === 'syncing' ||
    normalized === 'deploying proxy' ||
    normalized === 'configuring route' ||
    normalized === 'configuring dns' ||
    normalized === 'verifying'
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-orange-700 dark:text-orange-400 whitespace-nowrap">
        <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
        <span>{status}</span>
      </span>
    );
  }

  if (normalized === 'retrying') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <RefreshCw className="w-3.5 h-3.5 shrink-0" />
        <span>{status}</span>
      </span>
    );
  }

  if (
    normalized === 'queued' ||
    normalized === 'pending' ||
    normalized === 'partial' ||
    normalized === 'expired' ||
    normalized === 'unknown' ||
    normalized === 'draft'
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" />
        <span>{status}</span>
      </span>
    );
  }

  if (normalized === 'cancelled' || normalized === 'disconnected' || normalized === 'disabled' || normalized === 'removed') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
        <Ban className="w-3.5 h-3.5 shrink-0" />
        <span>{status}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
      <span>{status}</span>
    </span>
  );
}
