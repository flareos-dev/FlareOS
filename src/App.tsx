import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Cloud,
  Code2,
  Cpu,
  Database,
  GitBranch,
  Globe,
  History,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Rocket,
  RotateCcw,
  Settings,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { AccountsView } from './components/AccountsView';
import { AuthView } from './components/AuthView';
import { DeploymentsView } from './components/DeploymentsView';
import { GitTriggersView } from './components/GitTriggersView';
import { HistoryView, VersionsView } from './components/HistoryAndVersionsView';
import { MonitoringView, SettingsView, TeamView } from './components/MonitoringAndTeamView';
import { OverviewView } from './components/OverviewView';
import { ProjectsView } from './components/ProjectsView';
import { ResourcesView } from './components/ResourcesView';
import { WorkerProxyView } from './components/WorkerProxyView';
import { WorkersView } from './components/WorkersView';
import { apiFetch, clearAuthTokens, setAuthTokens } from './lib/api';
import type {
  AuthUser,
  CloudflareAccount,
  DeploymentBatch,
  DeploymentJob,
  OverviewMetrics,
  WorkerProject,
} from './types/api';

type NavTab =
  | 'overview'
  | 'accounts'
  | 'workers'
  | 'resources'
  | 'projects'
  | 'cicd'
  | 'deployments'
  | 'proxy'
  | 'history'
  | 'versions'
  | 'monitoring'
  | 'team'
  | 'settings';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'accounts', label: 'Cloudflare Accounts', icon: Cloud },
  { id: 'workers', label: 'Workers', icon: Cpu },
  { id: 'resources', label: 'Resources (D1/R2/KV)', icon: Database },
  { id: 'projects', label: 'Projects', icon: Code2 },
  { id: 'cicd', label: 'Git Auto-Deploy', icon: GitBranch },
  { id: 'deployments', label: 'Deployments & Canary', icon: Rocket },
  { id: 'proxy', label: 'Worker Proxy', icon: Globe },
  { id: 'history', label: 'Deployment History', icon: History },
  { id: 'versions', label: 'Versions & Rollbacks', icon: RotateCcw },
  { id: 'monitoring', label: 'Monitoring & Alerts', icon: Activity },
  { id: 'team', label: 'Team & Members', icon: Users },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem('wm_theme') : null;
    if (saved === 'dark' || saved === 'light') return saved;
    return 'dark';
  });

  const [user, setUser] = useState<AuthUser | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Core workspace state
  const [metrics, setMetrics] = useState<OverviewMetrics | null>(null);
  const [accounts, setAccounts] = useState<CloudflareAccount[]>([]);
  const [projects, setProjects] = useState<WorkerProject[]>([]);
  const [deployments, setDeployments] = useState<DeploymentJob[]>([]);
  const [batches, setBatches] = useState<DeploymentBatch[]>([]);
  const [preselectedDeployProjectId, setPreselectedDeployProjectId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    window.localStorage.setItem('wm_theme', theme);
  }, [theme]);

  const toggleTheme = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));

  const refreshWorkspace = useCallback(async () => {
    const [overviewRes, accountsRes, projectsRes, deploymentsRes] = await Promise.all([
      apiFetch<{ metrics: OverviewMetrics }>('/api/monitoring/overview'),
      apiFetch<{ accounts: CloudflareAccount[] }>('/api/accounts?pageSize=100'),
      apiFetch<{ projects: WorkerProject[] }>('/api/projects'),
      apiFetch<{ deployments: DeploymentJob[]; batches: DeploymentBatch[] }>('/api/deployments?pageSize=50'),
    ]);
    setMetrics(overviewRes.metrics);
    setAccounts(accountsRes.accounts);
    setProjects(projectsRes.projects);
    setDeployments(deploymentsRes.deployments);
    setBatches(deploymentsRes.batches);
  }, []);

  useEffect(() => {
    apiFetch<{ user: AuthUser; csrfToken: string }>('/api/auth/me')
      .then((res) => {
        setAuthTokens(res.csrfToken);
        setUser(res.user);
        return refreshWorkspace();
      })
      .catch(() => {
        setUser(null);
      })
      .finally(() => {
        setCheckingAuth(false);
      });
  }, [refreshWorkspace]);

  const handleAuthenticated = async (authedUser: AuthUser) => {
    setUser(authedUser);
    await refreshWorkspace();
  };

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } finally {
      clearAuthTokens();
      setUser(null);
      setAccounts([]);
      setProjects([]);
      setDeployments([]);
      setBatches([]);
    }
  };

  const handleSyncAll = async () => {
    setSyncingAll(true);
    try {
      await apiFetch('/api/workers/sync', { method: 'POST', body: JSON.stringify({}) });
      await refreshWorkspace();
    } finally {
      setSyncingAll(false);
    }
  };

  if (checkingAuth) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center text-xs text-slate-500">
        Loading FlareOS...
      </div>
    );
  }

  if (!user) {
    return <AuthView onAuthenticated={handleAuthenticated} theme={theme} onToggleTheme={toggleTheme} />;
  }

  const currentNavLabel = NAV_ITEMS.find((i) => i.id === activeTab)?.label || 'Overview';

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-md bg-orange-600 text-white flex items-center justify-center shrink-0">
            <Cloud className="w-4 h-4" />
          </div>
          <span className="font-semibold text-sm tracking-tight whitespace-nowrap">FlareOS</span>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-orange-50 dark:bg-orange-950/40 text-orange-700 dark:text-orange-400'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800 text-xs space-y-2">
          <div className="font-medium text-slate-900 dark:text-white truncate">{user.fullName}</div>
          <div className="text-slate-500 dark:text-slate-400 truncate">
            {user.organizationName} · {user.role}
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-950/60" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative w-64 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col z-10">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="font-semibold text-sm">FlareOS</span>
              <button type="button" onClick={() => setMobileMenuOpen(false)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium ${
                      activeTab === item.id
                        ? 'bg-orange-50 dark:bg-orange-950/40 text-orange-700 dark:text-orange-400'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-6 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 rounded border border-slate-200 dark:border-slate-700"
              aria-label="Open navigation"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
              <span>{user.organizationName}</span>
              <span className="mx-2">/</span>
              <span className="font-medium text-slate-900 dark:text-white">{currentNavLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle theme"
              className="p-2 rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-7xl w-full mx-auto">
          {activeTab === 'overview' && (
            <OverviewView
              metrics={metrics}
              accounts={accounts}
              deployments={deployments}
              onNavigate={(tab) => setActiveTab(tab as NavTab)}
              onSyncAll={handleSyncAll}
              syncing={syncingAll}
            />
          )}

          {activeTab === 'accounts' && (
            <AccountsView accounts={accounts} userRole={user.role} onRefresh={refreshWorkspace} />
          )}

          {activeTab === 'workers' && <WorkersView accounts={accounts} userRole={user.role} />}

          {activeTab === 'resources' && (
            <ResourcesView
              accounts={accounts}
              projects={projects}
              userRole={user.role}
              onRefresh={refreshWorkspace}
            />
          )}

          {activeTab === 'projects' && (
            <ProjectsView
              projects={projects}
              accounts={accounts}
              userRole={user.role}
              onRefresh={refreshWorkspace}
              onNavigateToDeploy={(projId) => {
                setPreselectedDeployProjectId(projId);
                setActiveTab('deployments');
              }}
            />
          )}

          {activeTab === 'cicd' && (
            <GitTriggersView
              projects={projects}
              accounts={accounts}
              userRole={user.role}
              onRefresh={refreshWorkspace}
            />
          )}

          {activeTab === 'deployments' && (
            <DeploymentsView
              projects={projects}
              accounts={accounts}
              deployments={deployments}
              batches={batches}
              userRole={user.role}
              preselectedProjectId={preselectedDeployProjectId}
              onRefresh={refreshWorkspace}
            />
          )}

          {activeTab === 'proxy' && <WorkerProxyView accounts={accounts} userRole={user.role} />}

          {activeTab === 'history' && <HistoryView batches={batches} deployments={deployments} />}

          {activeTab === 'versions' && (
            <VersionsView
              projects={projects}
              userRole={user.role}
              onRollbackStarted={async () => {
                await refreshWorkspace();
                setActiveTab('deployments');
              }}
            />
          )}

          {activeTab === 'monitoring' && (
            <MonitoringView metrics={metrics} accounts={accounts} userRole={user.role} />
          )}

          {activeTab === 'team' && <TeamView currentUser={user} />}

          {activeTab === 'settings' && (
            <SettingsView currentUser={user} theme={theme} onToggleTheme={toggleTheme} />
          )}
        </main>
      </div>
    </div>
  );
}
