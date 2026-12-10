import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { HardDrive, Loader2 } from 'lucide-react';
import { useAuth } from '@/auth';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from 'sonner';
import { systemConfigService } from '@/services/system-config.service';
import { unwrapHostFlags } from '@/components/maintenance/host-flags-view';
import {
  hostPanelService,
  type BlockDevice,
  type HostCommandResult,
} from '@/services/host-panel.service';
import {
  APT_CLEAN_COMMAND,
  APT_UPDATE_COMMAND,
  FULL_UPGRADE_COMMAND,
  PACKAGE_NAME,
  PROTECTED_STOP_UNITS,
  UNIT_NAME,
  addressCommand,
  growCommand,
  holdCommand,
  hostCommandsWillRun,
  isCidr,
  isDisk,
  isIface,
  isIp,
  isPartition,
  isPowerControl,
  packageCommand,
  plannedPowerCommand,
  powerCommand,
  routeCommand,
  serviceCommand,
  upgradeLogOutcome,
} from '@/components/host/commands';

function errorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'response' in err) {
    const msg = (err as { response?: { data?: { message?: string } } }).response?.data?.message;
    if (msg) return msg;
  }
  return fallback;
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value)) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
}

function CommandResult({
  result,
  log,
  status,
  logStatus,
}: {
  result: HostCommandResult | null;
  log?: string;
  status?: string;
  logStatus?: string;
}) {
  const { t } = useTranslation();
  if (!result && !log) return null;
  return (
    <div className="space-y-2">
      {result && (
        <>
          <p className="text-sm text-muted-foreground">{status ?? (result.executed ? t('host.ran') : t('host.planned'))}</p>
          <div>
            <Label>{t('host.command')}</Label>
            <pre className="mt-1 whitespace-pre-wrap break-all rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
              {result.command}
            </pre>
          </div>
          <div>
            <Label>{t('host.result')}</Label>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
              {result.output}
            </pre>
          </div>
        </>
      )}
      {log != null && (
        <div>
          {logStatus && <p className="text-sm text-muted-foreground">{logStatus}</p>}
          <Label>{t('host.packages.log')}</Label>
          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
            {log}
          </pre>
        </div>
      )}
    </div>
  );
}

function ConfirmButton({
  label,
  command,
  disabled,
  pending,
  variant = 'outline',
  onConfirm,
}: {
  label: string;
  command: string;
  disabled?: boolean;
  pending?: boolean;
  variant?: 'outline' | 'destructive';
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" variant={variant} disabled={disabled || pending}>
          {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('host.confirmTitle')}</AlertDialogTitle>
          <AlertDialogDescription className="text-left">
            {t('host.confirmHint')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <pre className="whitespace-pre-wrap break-all rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
          {command}
        </pre>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('host.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{t('host.confirm')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function CollectedWith({ command }: { command?: string }) {
  if (!command) return null;
  return (
    <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground">{command}</pre>
  );
}

function flattenDevices(devices: BlockDevice[], depth = 0): Array<{ device: BlockDevice; depth: number }> {
  const rows: Array<{ device: BlockDevice; depth: number }> = [];
  for (const device of devices) {
    rows.push({ device, depth });
    rows.push(...flattenDevices(device.children, depth + 1));
  }
  return rows;
}

function partitionChoices(diskName: string, children: BlockDevice[]): string[] {
  const numbers = children.flatMap((child) => {
    const match = new RegExp(`^${diskName}p?(\\d+)$`).exec(child.name);
    return match?.[1] ? [match[1]] : [];
  });
  return [...new Set(numbers)];
}

export default function Host() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const flags = useQuery({
    queryKey: ['system-config', 'host-flags'],
    queryFn: async () => {
      const res = await systemConfigService.getHostFlags();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load host flags');
      return res.data;
    },
    enabled: isAdmin,
  });
  const gate = hostCommandsWillRun(unwrapHostFlags(flags.data)?.effective);

  if (!isAdmin) {
    return (
      <Alert>
        <AlertTitle>{t('host.adminOnlyTitle')}</AlertTitle>
        <AlertDescription>{t('host.adminOnlyHint')}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="rounded-lg bg-primary/10 p-2">
          <HardDrive className="h-6 w-6 text-primary" />
        </div>
        <div>
          <h1 className="text-3xl font-bold tracking-tight">{t('host.title')}</h1>
          <p className="text-muted-foreground">{t('host.subtitle')}</p>
        </div>
      </div>
      <Alert>
        <AlertTitle>
          {gate == null ? t('host.statusChecking') : gate ? t('host.statusRun') : t('host.statusPlanned')}
        </AlertTitle>
        <AlertDescription>
          <Link to="/maintenance" className="underline">
            {t('host.statusMaintenance')}
          </Link>
        </AlertDescription>
      </Alert>
      <OverviewSection commandsAllowed={gate} />
      <PackagesSection />
      <NetworkSection />
      <DisksSection />
      <ServicesSection />
    </div>
  );
}

function loadText(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : '—';
}

function OverviewSection({ commandsAllowed }: { commandsAllowed: boolean | null }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<HostCommandResult | null>(null);
  const overview = useQuery({
    queryKey: ['host', 'overview'],
    queryFn: async () => {
      const res = await hostPanelService.getOverview();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load overview');
      return res.data;
    },
  });
  const power = useMutation({
    mutationFn: (action: 'reboot' | 'poweroff') => hostPanelService.changePower(action),
    onSuccess: (res, action) => {
      if (!res.success || !res.data) {
        toast.error(res.message || t('host.loadFailed'));
        return;
      }
      setResult(res.data.command ? res.data : { ...res.data, command: powerCommand(action) });
      toast[res.data.executed ? 'success' : 'info'](res.data.executed ? t('host.ran') : t('host.planned'));
    },
    onError: (err, action) => {
      const output = errorMessage(err, t('host.loadFailed'));
      setResult({ command: powerCommand(action), executed: false, output });
      toast.error(output);
    },
  });
  const data = overview.data;
  const used = data && typeof data.totalMemory === 'number' && typeof data.freeMemory === 'number'
    ? data.totalMemory - data.freeMemory
    : 0;
  const rootFree = data?.rootFreeBytes;
  const rootTotal = data?.rootTotalBytes;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('host.overview.title')}</CardTitle>
        <CardDescription>{t('host.overview.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {overview.isLoading && <p className="text-sm text-muted-foreground">{t('host.loading')}</p>}
        {overview.isError && <p className="text-sm text-muted-foreground">{t('host.loadFailed')}</p>}
        {data && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="rounded-md border border-border p-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.hostname')}</div>
              <div className="mt-1 font-medium break-all">{data.hostname || '—'}</div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.os')}</div>
              <div className="mt-1 font-medium">{data.os || '—'}</div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.kernel')}</div>
              <div className="mt-1 font-medium">{data.kernel || '—'}</div>
            </div>
            <div className="rounded-md border border-border p-3 sm:col-span-2 lg:col-span-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.cpu')}</div>
              <div className="mt-1 font-medium break-words">{data.cpuModel || '—'}</div>
            </div>
            <div className="rounded-md border border-border bg-muted/40 p-3 sm:col-span-2">
              <div className="text-sm text-muted-foreground">{t('host.overview.rootFree')}</div>
              <div className="mt-1 text-lg font-medium">
                {typeof rootFree === 'number' ? formatBytes(rootFree) : '—'}
                {typeof rootTotal === 'number' ? ` / ${formatBytes(rootTotal)}` : ''}
              </div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.load')}</div>
              <div className="mt-1 font-medium">
                {loadText(data.load1)} {loadText(data.load5)} {loadText(data.load15)}
              </div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.memory')}</div>
              <div className="mt-1 font-medium">
                {formatBytes(used)} / {formatBytes(data.totalMemory)}
              </div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-sm text-muted-foreground">{t('host.overview.uptime')}</div>
              <div className="mt-1 font-medium">{typeof data.uptime === 'number' ? formatUptime(data.uptime) : '—'}</div>
            </div>
          </div>
        )}
        <div className="space-y-2">
          <div className="text-sm font-medium">{t('host.overview.power')}</div>
          <p className="text-xs text-muted-foreground">{t('host.overview.powerHint')}</p>
          {commandsAllowed === false && (
            <pre className="whitespace-pre-wrap break-all rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">
              {plannedPowerCommand('reboot')}
              {'\n'}
              {plannedPowerCommand('poweroff')}
            </pre>
          )}
          <div className="flex flex-wrap gap-2">
            <ConfirmButton
              label={t('host.overview.reboot')}
              command={powerCommand('reboot')}
              pending={power.isPending}
              onConfirm={() => power.mutate('reboot')}
            />
            <ConfirmButton
              label={t('host.overview.shutdown')}
              command={powerCommand('poweroff')}
              variant="destructive"
              pending={power.isPending}
              onConfirm={() => power.mutate('poweroff')}
            />
          </div>
          <CommandResult result={result} />
        </div>
      </CardContent>
    </Card>
  );
}

function PackagesSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [packageName, setPackageName] = useState('');
  const [holdName, setHoldName] = useState('');
  const [result, setResult] = useState<HostCommandResult | null>(null);
  const [pollLog, setPollLog] = useState(false);
  const [upgradeRunId, setUpgradeRunId] = useState<string | null>(null);
  const [upgradeOutcome, setUpgradeOutcome] = useState<'running' | 'done' | 'failed'>('running');
  const [upgradeExitCode, setUpgradeExitCode] = useState<number | null>(null);
  const apt = useQuery({
    queryKey: ['host', 'apt'],
    queryFn: async () => {
      const res = await hostPanelService.getApt();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load packages');
      return res.data;
    },
  });
  const log = useQuery({
    queryKey: ['host', 'full-upgrade-log'],
    queryFn: async () => {
      const res = await hostPanelService.fullUpgradeLog();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load upgrade log');
      return res.data;
    },
    enabled: pollLog,
    refetchInterval: pollLog ? 2000 : false,
  });
  useEffect(() => {
    if (!pollLog) return;
    const timer = setTimeout(() => setPollLog(false), 45 * 60 * 1000);
    return () => clearTimeout(timer);
  }, [pollLog]);
  useEffect(() => {
    if (!pollLog || !upgradeRunId || !log.data) return;
    const outcome = upgradeLogOutcome(log.data.content, upgradeRunId);
    if (outcome.state === 'running') return;
    setPollLog(false);
    setUpgradeOutcome(outcome.state);
    setUpgradeExitCode(outcome.exitCode);
    if (outcome.state === 'done') {
      queryClient.invalidateQueries({ queryKey: ['host', 'apt'] });
      toast.success(t('host.ran'));
      return;
    }
    toast.error(t('host.packages.upgradeFailed', { code: outcome.exitCode ?? '' }));
  }, [pollLog, upgradeRunId, log.data, queryClient, t]);

  const finish = (res: { success: boolean; data?: HostCommandResult; message?: string }, reload?: boolean) => {
    if (!res.success || !res.data) {
      toast.error(res.message || t('host.loadFailed'));
      return;
    }
    setResult(res.data);
    if (res.data.scheduled && res.data.runId) {
      setUpgradeRunId(res.data.runId);
      setUpgradeOutcome('running');
      setUpgradeExitCode(null);
      setPollLog(true);
      toast.info(t('host.packages.upgradeRunning'));
      return;
    }
    if (reload) queryClient.invalidateQueries({ queryKey: ['host', 'apt'] });
    if (res.data.executed) toast.success(t('host.ran'));
    else toast.info(t('host.planned'));
  };
  const fail = (err: unknown, command: string) => {
    const output = errorMessage(err, t('host.loadFailed'));
    setResult({ command, executed: false, output });
    toast.error(output);
  };

  const refresh = useMutation({
    mutationFn: () => hostPanelService.refreshApt(),
    onSuccess: (res) => finish(res, true),
    onError: (err) => fail(err, APT_UPDATE_COMMAND),
  });
  const clean = useMutation({
    mutationFn: () => hostPanelService.cleanCache(),
    onSuccess: (res) => finish(res, true),
    onError: (err) => fail(err, APT_CLEAN_COMMAND),
  });
  const pkg = useMutation({
    mutationFn: (action: 'install' | 'remove') => hostPanelService.changePackage(action, packageName.trim()),
    onSuccess: (res) => finish(res, true),
    onError: (err, action) => fail(err, packageCommand(action, packageName.trim())),
  });
  const hold = useMutation({
    mutationFn: (action: 'hold' | 'unhold') => hostPanelService.changeHold(action, holdName.trim()),
    onSuccess: (res) => finish(res, true),
    onError: (err, action) => fail(err, holdCommand(action, holdName.trim())),
  });
  const upgrade = useMutation({
    mutationFn: () => hostPanelService.fullUpgrade(),
    onSuccess: (res) => finish(res, true),
    onError: (err) => fail(err, FULL_UPGRADE_COMMAND),
  });

  const packageOk = PACKAGE_NAME.test(packageName.trim());
  const holdOk = PACKAGE_NAME.test(holdName.trim());
  const data = apt.data;
  const logText = log.data?.content || (log.data && !log.data.exists ? t('host.packages.logEmpty') : '');
  const showUpgradeLog = Boolean(upgradeRunId);
  const upgradeStatusText = upgradeOutcome === 'done'
    ? t('host.ran')
    : upgradeOutcome === 'failed'
      ? t('host.packages.upgradeFailed', { code: upgradeExitCode ?? '' })
      : t('host.packages.upgradeRunning');
  const resultStatus = result?.scheduled && result.runId === upgradeRunId ? upgradeStatusText : undefined;
  const logStatus = showUpgradeLog && resultStatus == null ? upgradeStatusText : undefined;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('host.packages.title')}</CardTitle>
        <CardDescription>{t('host.packages.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {apt.isLoading && <p className="text-sm text-muted-foreground">{t('host.loading')}</p>}
        {apt.isError && <p className="text-sm text-muted-foreground">{t('host.loadFailed')}</p>}
        <CollectedWith command={data?.command} />
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.packages.pending')}</h3>
          <p className="mb-2 text-xs text-muted-foreground">{t('host.packages.stale')}</p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('host.packages.name')}</TableHead>
                <TableHead>{t('host.packages.installed')}</TableHead>
                <TableHead>{t('host.packages.candidate')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.pending ?? []).map((row) => (
                <TableRow key={row.name}>
                  <TableCell>{row.name}</TableCell>
                  <TableCell>{row.installed || '—'}</TableCell>
                  <TableCell>{row.candidate}</TableCell>
                </TableRow>
              ))}
              {data && data.pending.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-muted-foreground">{t('host.packages.none')}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.packages.holds')}</h3>
          {data && data.holds.length === 0 && <p className="text-sm text-muted-foreground">{t('host.packages.noHolds')}</p>}
          <ul className="text-sm">
            {(data?.holds ?? []).map((name) => (
              <li key={name} className="font-mono">{name}</li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.packages.history')}</h3>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('host.packages.when')}</TableHead>
                <TableHead>{t('host.packages.historyCommand')}</TableHead>
                <TableHead>{t('host.packages.historyDetail')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.history ?? []).map((row) => (
                <TableRow key={`${row.startDate}-${row.commandline}`}>
                  <TableCell className="whitespace-nowrap">{row.startDate}</TableCell>
                  <TableCell className="font-mono text-xs">{row.commandline}</TableCell>
                  <TableCell className="text-xs">
                    {[row.install && `Install: ${row.install}`, row.upgrade && `Upgrade: ${row.upgrade}`, row.remove && `Remove: ${row.remove}`]
                      .filter(Boolean)
                      .join(' · ') || '—'}
                  </TableCell>
                </TableRow>
              ))}
              {data && data.history.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-muted-foreground">{t('host.packages.noHistory')}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="flex flex-wrap gap-2">
          <ConfirmButton label={t('host.packages.refresh')} command={APT_UPDATE_COMMAND} pending={refresh.isPending} onConfirm={() => refresh.mutate()} />
          <ConfirmButton label={t('host.packages.clean')} command={APT_CLEAN_COMMAND} pending={clean.isPending} onConfirm={() => clean.mutate()} />
          <ConfirmButton label={t('host.packages.fullUpgrade')} command={FULL_UPGRADE_COMMAND} pending={upgrade.isPending} onConfirm={() => upgrade.mutate()} />
        </div>
        <p className="text-xs text-muted-foreground">{t('host.packages.fullUpgradeHint')}</p>
        <div className="space-y-2">
          <Label htmlFor="host-package-name">{t('host.packages.onePackage')}</Label>
          <Input id="host-package-name" value={packageName} onChange={(event) => setPackageName(event.target.value)} placeholder={t('host.packages.packageName')} />
          <div className="flex flex-wrap gap-2">
            <ConfirmButton
              label={t('host.packages.install')}
              command={packageCommand('install', packageName.trim() || '…')}
              disabled={!packageOk}
              pending={pkg.isPending}
              onConfirm={() => pkg.mutate('install')}
            />
            <ConfirmButton
              label={t('host.packages.remove')}
              command={packageCommand('remove', packageName.trim() || '…')}
              disabled={!packageOk}
              pending={pkg.isPending}
              onConfirm={() => pkg.mutate('remove')}
            />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="host-hold-name">{t('host.packages.holds')}</Label>
          <Input id="host-hold-name" value={holdName} onChange={(event) => setHoldName(event.target.value)} placeholder={t('host.packages.packageName')} />
          <div className="flex flex-wrap gap-2">
            <ConfirmButton
              label={t('host.packages.hold')}
              command={holdCommand('hold', holdName.trim() || '…')}
              disabled={!holdOk}
              pending={hold.isPending}
              onConfirm={() => hold.mutate('hold')}
            />
            <ConfirmButton
              label={t('host.packages.unhold')}
              command={holdCommand('unhold', holdName.trim() || '…')}
              disabled={!holdOk}
              pending={hold.isPending}
              onConfirm={() => hold.mutate('unhold')}
            />
          </div>
        </div>
        <CommandResult result={result} log={showUpgradeLog ? logText : undefined} status={resultStatus} logStatus={logStatus} />
      </CardContent>
    </Card>
  );
}

function NetworkSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [iface, setIface] = useState('');
  const [cidr, setCidr] = useState('');
  const [destination, setDestination] = useState('default');
  const [via, setVia] = useState('');
  const [dev, setDev] = useState('none');
  const [result, setResult] = useState<HostCommandResult | null>(null);
  const network = useQuery({
    queryKey: ['host', 'network'],
    queryFn: async () => {
      const res = await hostPanelService.getNetwork();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load network');
      return res.data;
    },
  });
  const finish = (res: { success: boolean; data?: HostCommandResult; message?: string }) => {
    if (!res.success || !res.data) {
      toast.error(res.message || t('host.loadFailed'));
      return;
    }
    setResult(res.data);
    if (res.data.executed) queryClient.invalidateQueries({ queryKey: ['host', 'network'] });
    toast[res.data.executed ? 'success' : 'info'](res.data.executed ? t('host.ran') : t('host.planned'));
  };
  const fail = (err: unknown, command: string) => {
    const output = errorMessage(err, t('host.loadFailed'));
    setResult({ command, executed: false, output });
    toast.error(output);
  };
  const address = useMutation({
    mutationFn: (action: 'add' | 'del') => hostPanelService.changeInterface(action, iface, cidr.trim()),
    onSuccess: finish,
    onError: (err, action) => fail(err, addressCommand(action, iface, cidr.trim())),
  });
  const route = useMutation({
    mutationFn: (action: 'add' | 'del') =>
      hostPanelService.changeRoute(action, destination.trim(), via.trim(), dev === 'none' ? undefined : dev),
    onSuccess: finish,
    onError: (err, action) => fail(err, routeCommand(action, destination.trim(), via.trim(), dev === 'none' ? undefined : dev)),
  });
  const data = network.data;
  const ifaces = (data?.interfaces ?? []).map((row) => row.name).filter(isIface);
  const addressOk = isIface(iface) && isCidr(cidr.trim());
  const routeOk = (destination.trim() === 'default' || isCidr(destination.trim())) && isIp(via.trim()) && (dev === 'none' || isIface(dev));
  const routeDev = dev === 'none' ? undefined : dev;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('host.network.title')}</CardTitle>
        <CardDescription>{t('host.network.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {network.isLoading && <p className="text-sm text-muted-foreground">{t('host.loading')}</p>}
        {network.isError && <p className="text-sm text-muted-foreground">{t('host.loadFailed')}</p>}
        <CollectedWith command={data?.command} />
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.network.interfaces')}</h3>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('host.network.name')}</TableHead>
                <TableHead>{t('host.network.state')}</TableHead>
                <TableHead>{t('host.network.mac')}</TableHead>
                <TableHead>{t('host.network.addresses')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.interfaces ?? []).map((row) => (
                <TableRow key={row.name}>
                  <TableCell>{row.name}</TableCell>
                  <TableCell>{row.operstate}{row.mtu != null ? ` · mtu ${row.mtu}` : ''}</TableCell>
                  <TableCell className="font-mono text-xs">{row.mac}</TableCell>
                  <TableCell className="font-mono text-xs">
                    {(row.addresses ?? []).length === 0
                      ? '—'
                      : (row.addresses ?? []).map((addr) => (
                          <div key={`${addr.family}-${addr.local}-${addr.prefixlen ?? ''}-${addr.scope ?? ''}`}>
                            {addr.local}{addr.prefixlen != null ? `/${addr.prefixlen}` : ''}
                            <span className="text-muted-foreground">
                              {' '}{addr.family || '—'} {t('host.network.scope')} {addr.scope || '—'}
                            </span>
                          </div>
                        ))}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.network.routes')}</h3>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('host.network.destination')}</TableHead>
                <TableHead>{t('host.network.via')}</TableHead>
                <TableHead>{t('host.network.device')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.routes ?? []).map((row, index) => (
                <TableRow key={`${row.destination}-${row.via}-${row.dev}-${index}`}>
                  <TableCell className="font-mono text-xs">{row.destination}</TableCell>
                  <TableCell className="font-mono text-xs">{row.via || '—'}</TableCell>
                  <TableCell>{row.dev}{row.protocol ? ` · ${row.protocol}` : ''}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.network.dns')}</h3>
          {data && data.dns.nameservers.length === 0 && data.dns.search.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('host.network.noDns')}</p>
          )}
          {data && data.dns.nameservers.length > 0 && (
            <p className="text-sm">{t('host.network.nameservers')}: {data.dns.nameservers.join(', ')}</p>
          )}
          {data && data.dns.search.length > 0 && (
            <p className="text-sm">{t('host.network.search')}: {data.dns.search.join(', ')}</p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t('host.network.liveHint')}</p>
        <div className="space-y-2">
          <Label>{t('host.network.addressAction')}</Label>
          <div className="flex flex-wrap gap-2">
            <Select value={iface || undefined} onValueChange={setIface}>
              <SelectTrigger className="w-40"><SelectValue placeholder={t('host.network.name')} /></SelectTrigger>
              <SelectContent>
                {ifaces.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
            <Input className="w-48" value={cidr} onChange={(event) => setCidr(event.target.value)} placeholder={t('host.network.cidr')} />
          </div>
          <div className="flex flex-wrap gap-2">
            <ConfirmButton label={t('host.network.add')} command={addressCommand('add', iface || '…', cidr.trim() || '…')} disabled={!addressOk} pending={address.isPending} onConfirm={() => address.mutate('add')} />
            <ConfirmButton label={t('host.network.delete')} command={addressCommand('del', iface || '…', cidr.trim() || '…')} disabled={!addressOk} pending={address.isPending} onConfirm={() => address.mutate('del')} />
          </div>
        </div>
        <div className="space-y-2">
          <Label>{t('host.network.routeAction')}</Label>
          <div className="flex flex-wrap gap-2">
            <Input className="w-40" value={destination} onChange={(event) => setDestination(event.target.value)} placeholder={t('host.network.destination')} />
            <Input className="w-40" value={via} onChange={(event) => setVia(event.target.value)} placeholder={t('host.network.via')} />
            <Select value={dev} onValueChange={setDev}>
              <SelectTrigger className="w-40"><SelectValue placeholder={t('host.network.optionalDev')} /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t('host.network.optionalDev')}</SelectItem>
                {ifaces.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-wrap gap-2">
            <ConfirmButton label={t('host.network.add')} command={routeCommand('add', destination.trim() || '…', via.trim() || '…', routeDev)} disabled={!routeOk} pending={route.isPending} onConfirm={() => route.mutate('add')} />
            <ConfirmButton label={t('host.network.delete')} command={routeCommand('del', destination.trim() || '…', via.trim() || '…', routeDev)} disabled={!routeOk} pending={route.isPending} onConfirm={() => route.mutate('del')} />
          </div>
        </div>
        <CommandResult result={result} />
      </CardContent>
    </Card>
  );
}

function DisksSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [disk, setDisk] = useState('');
  const [partition, setPartition] = useState('');
  const [result, setResult] = useState<HostCommandResult | null>(null);
  const disks = useQuery({
    queryKey: ['host', 'disks'],
    queryFn: async () => {
      const res = await hostPanelService.getDisks();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load disks');
      return res.data;
    },
  });
  const grow = useMutation({
    mutationFn: () => hostPanelService.growPartition(disk, partition),
    onSuccess: (res) => {
      if (!res.success || !res.data) {
        toast.error(res.message || t('host.loadFailed'));
        return;
      }
      setResult(res.data);
      if (res.data.executed) queryClient.invalidateQueries({ queryKey: ['host', 'disks'] });
      toast[res.data.executed ? 'success' : 'info'](res.data.executed ? t('host.ran') : t('host.planned'));
    },
    onError: (err) => {
      const output = errorMessage(err, t('host.loadFailed'));
      setResult({ command: growCommand(disk, partition), executed: false, output });
      toast.error(output);
    },
  });
  const data = disks.data;
  const flat = flattenDevices(data?.devices ?? []);
  const diskChoices = flat
    .map((row) => row.device)
    .filter((device) => device.type === 'disk' && isDisk(`/dev/${device.name}`));
  const selected = diskChoices.find((device) => `/dev/${device.name}` === disk);
  const parts = selected ? partitionChoices(selected.name, selected.children) : [];
  const growOk = isDisk(disk) && isPartition(partition);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('host.disks.title')}</CardTitle>
        <CardDescription>{t('host.disks.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {disks.isLoading && <p className="text-sm text-muted-foreground">{t('host.loading')}</p>}
        {disks.isError && <p className="text-sm text-muted-foreground">{t('host.loadFailed')}</p>}
        <CollectedWith command={data?.command} />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('host.disks.mount')}</TableHead>
              <TableHead>{t('host.disks.filesystem')}</TableHead>
              <TableHead>{t('host.disks.size')}</TableHead>
              <TableHead>{t('host.disks.used')}</TableHead>
              <TableHead>{t('host.disks.available')}</TableHead>
              <TableHead>{t('host.disks.percent')}</TableHead>
              <TableHead>{t('host.disks.inodes')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(data?.mounts ?? []).map((row) => (
              <TableRow key={`${row.filesystem}-${row.mount}`}>
                <TableCell>{row.mount}</TableCell>
                <TableCell className="font-mono text-xs">{row.filesystem}</TableCell>
                <TableCell>{formatBytes(row.size)}</TableCell>
                <TableCell>{formatBytes(row.used)}</TableCell>
                <TableCell>{formatBytes(row.available)}</TableCell>
                <TableCell>{row.percent}</TableCell>
                <TableCell>{row.inodePercent ?? '—'}{row.inodesUsed != null ? ` (${row.inodesUsed}/${row.inodes})` : ''}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('host.disks.devices')}</h3>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('host.network.name')}</TableHead>
                <TableHead>{t('host.disks.size')}</TableHead>
                <TableHead>{t('host.disks.type')}</TableHead>
                <TableHead>{t('host.disks.filesystem')}</TableHead>
                <TableHead>{t('host.disks.mount')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {flat.map(({ device, depth }) => (
                <TableRow key={`${device.name}-${depth}-${device.mountpoint ?? ''}`}>
                  <TableCell style={{ paddingLeft: 12 + depth * 16 }}>{device.name}</TableCell>
                  <TableCell>{device.size != null ? formatBytes(device.size) : '—'}</TableCell>
                  <TableCell>{device.type}</TableCell>
                  <TableCell>{device.fstype ?? '—'}</TableCell>
                  <TableCell>{device.mountpoint ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <p className="text-xs text-muted-foreground">{t('host.disks.growHint')}</p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label>{t('host.disks.disk')}</Label>
            <Select value={disk || undefined} onValueChange={(value) => { setDisk(value); setPartition(''); }}>
              <SelectTrigger className="w-48"><SelectValue placeholder={t('host.disks.disk')} /></SelectTrigger>
              <SelectContent>
                {diskChoices.map((device) => (
                  <SelectItem key={device.name} value={`/dev/${device.name}`}>{`/dev/${device.name}`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{t('host.disks.partition')}</Label>
            {parts.length > 0 ? (
              <Select value={partition || undefined} onValueChange={setPartition}>
                <SelectTrigger className="w-28"><SelectValue placeholder="#" /></SelectTrigger>
                <SelectContent>
                  {parts.map((part) => <SelectItem key={part} value={part}>{part}</SelectItem>)}
                </SelectContent>
              </Select>
            ) : (
              <Input className="w-28" value={partition} onChange={(event) => setPartition(event.target.value)} placeholder="#" />
            )}
          </div>
          <ConfirmButton
            label={t('host.disks.grow')}
            command={growCommand(disk || '…', partition || '…')}
            disabled={!growOk}
            pending={grow.isPending}
            onConfirm={() => grow.mutate()}
          />
        </div>
        <CommandResult result={result} />
      </CardContent>
    </Card>
  );
}

function ServicesSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [unit, setUnit] = useState('');
  const [result, setResult] = useState<HostCommandResult | null>(null);
  const services = useQuery({
    queryKey: ['host', 'services'],
    queryFn: async () => {
      const res = await hostPanelService.getServices();
      if (!res.success || !res.data) throw new Error(res.message || 'Failed to load services');
      return res.data;
    },
  });
  const change = useMutation({
    mutationFn: (action: 'start' | 'stop' | 'restart') => hostPanelService.changeService(action, unit),
    onSuccess: (res) => {
      if (!res.success || !res.data) {
        toast.error(res.message || t('host.loadFailed'));
        return;
      }
      setResult(res.data);
      if (res.data.executed) queryClient.invalidateQueries({ queryKey: ['host', 'services'] });
      toast[res.data.executed ? 'success' : 'info'](res.data.executed ? t('host.ran') : t('host.planned'));
    },
    onError: (err, action) => {
      const output = errorMessage(err, t('host.loadFailed'));
      setResult({ command: serviceCommand(action, unit), executed: false, output });
      toast.error(output);
    },
  });
  const data = services.data;
  const units = (data?.units ?? []).map((row) => row.unit).filter((name) => UNIT_NAME.test(name) && !isPowerControl(name));
  const unitOk = UNIT_NAME.test(unit) && !isPowerControl(unit);
  const stopBlocked = PROTECTED_STOP_UNITS.has(unit);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('host.services.title')}</CardTitle>
        <CardDescription>{t('host.services.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {services.isLoading && <p className="text-sm text-muted-foreground">{t('host.loading')}</p>}
        {services.isError && <p className="text-sm text-muted-foreground">{t('host.loadFailed')}</p>}
        <CollectedWith command={data?.command} />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('host.services.unit')}</TableHead>
              <TableHead>{t('host.services.active')}</TableHead>
              <TableHead>{t('host.services.sub')}</TableHead>
              <TableHead>{t('host.services.descriptionColumn')}</TableHead>
              <TableHead>{t('host.services.since')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(data?.units ?? []).map((row) => (
              <TableRow key={row.unit}>
                <TableCell className="font-mono text-xs">{row.unit}</TableCell>
                <TableCell>{row.active}</TableCell>
                <TableCell>{row.sub}</TableCell>
                <TableCell>{row.description || '—'}</TableCell>
                <TableCell>{row.since || '—'}</TableCell>
              </TableRow>
            ))}
            {data && data.units.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-muted-foreground">{t('host.services.none')}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label>{t('host.services.unit')}</Label>
            <Select value={unit || undefined} onValueChange={setUnit}>
              <SelectTrigger className="w-80"><SelectValue placeholder={t('host.services.unit')} /></SelectTrigger>
              <SelectContent>
                {units.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <ConfirmButton label={t('host.services.start')} command={serviceCommand('start', unit || '…')} disabled={!unitOk} pending={change.isPending} onConfirm={() => change.mutate('start')} />
          <ConfirmButton label={t('host.services.stop')} command={serviceCommand('stop', unit || '…')} disabled={!unitOk || stopBlocked} pending={change.isPending} onConfirm={() => change.mutate('stop')} />
          <ConfirmButton label={t('host.services.restart')} command={serviceCommand('restart', unit || '…')} disabled={!unitOk || stopBlocked} pending={change.isPending} onConfirm={() => change.mutate('restart')} />
        </div>
        {stopBlocked && <p className="text-xs text-muted-foreground">{t('host.services.protected')}</p>}
        <CommandResult result={result} />
      </CardContent>
    </Card>
  );
}
