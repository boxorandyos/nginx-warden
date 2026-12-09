import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { toast } from 'sonner';
import { systemConfigService, type HostFlagsView } from '@/services/system-config.service';

type HostCommandMode = 'follow' | 'allow' | 'plan';

interface HostFlagForm {
  productUpdate: boolean;
  hostCommands: HostCommandMode;
  gitRemote: string;
  gitBranch: string;
  noStash: boolean;
  nftDisabled: boolean;
  crowdsecLua: boolean;
  upstreamHealth: boolean;
  smtpSecure: boolean;
}

function looseOn(value: string | null | undefined): boolean {
  return value === '1' || value === 'true';
}

function hostCommandMode(view: HostFlagsView): HostCommandMode {
  const hasOverride = Object.prototype.hasOwnProperty.call(view.overrides, 'WARDEN_ALLOW_HOST_UPDATE');
  const value = hasOverride ? view.overrides.WARDEN_ALLOW_HOST_UPDATE : view.boot.WARDEN_ALLOW_HOST_UPDATE;
  if (value === '1' || value === 'true') return 'allow';
  if (value === '0' || value === 'false') return 'plan';
  return 'follow';
}

function looseInherited(value: string | null | undefined): '1' | '0' {
  return value === '1' || value === 'true' ? '1' : '0';
}

function strictInherited(value: string | null | undefined): 'true' | 'false' {
  return value === 'true' ? 'true' : 'false';
}

function hostInherited(value: string | null | undefined): HostCommandMode {
  if (value === '1' || value === 'true') return 'allow';
  if (value === '0' || value === 'false') return 'plan';
  return 'follow';
}

/** Persist a flag only when it differs from the process environment. */
function overridesFromForm(
  form: HostFlagForm,
  boot: HostFlagsView['boot'],
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const product = form.productUpdate ? '1' : '0';
  if (product !== looseInherited(boot.ENABLE_WEB_SYSTEM_UPDATE)) {
    out.ENABLE_WEB_SYSTEM_UPDATE = product;
  }
  if (form.hostCommands !== hostInherited(boot.WARDEN_ALLOW_HOST_UPDATE)) {
    out.WARDEN_ALLOW_HOST_UPDATE =
      form.hostCommands === 'allow' ? '1' : form.hostCommands === 'plan' ? '0' : null;
  }
  const remote = form.gitRemote.trim();
  if (remote && remote !== (boot.UPDATE_GIT_REMOTE ?? '').trim()) out.UPDATE_GIT_REMOTE = remote;
  const branch = form.gitBranch.trim();
  if (branch && branch !== (boot.UPDATE_GIT_BRANCH ?? '').trim()) out.UPDATE_GIT_BRANCH = branch;
  const noStash = form.noStash ? '1' : '0';
  if (noStash !== looseInherited(boot.UPDATE_GIT_NO_STASH)) out.UPDATE_GIT_NO_STASH = noStash;
  const nft = form.nftDisabled ? '1' : '0';
  if (nft !== looseInherited(boot.NFT_APPLY_DISABLED)) out.NFT_APPLY_DISABLED = nft;
  const lua = form.crowdsecLua ? 'true' : 'false';
  if (lua !== strictInherited(boot.ENABLE_CROWDSEC_NGINX_LUA)) out.ENABLE_CROWDSEC_NGINX_LUA = lua;
  const health = form.upstreamHealth ? 'true' : 'false';
  if (health !== strictInherited(boot.UPSTREAM_HEALTH_ON_SAVE)) out.UPSTREAM_HEALTH_ON_SAVE = health;
  const smtp = form.smtpSecure ? 'true' : 'false';
  if (smtp !== strictInherited(boot.SMTP_SECURE)) out.SMTP_SECURE = smtp;
  return out;
}

function toForm(view: HostFlagsView): HostFlagForm {
  return {
    productUpdate: looseOn(view.effective.ENABLE_WEB_SYSTEM_UPDATE),
    hostCommands: hostCommandMode(view),
    gitRemote: view.effective.UPDATE_GIT_REMOTE ?? '',
    gitBranch: view.effective.UPDATE_GIT_BRANCH ?? '',
    noStash: looseOn(view.effective.UPDATE_GIT_NO_STASH),
    nftDisabled: looseOn(view.effective.NFT_APPLY_DISABLED),
    crowdsecLua: view.effective.ENABLE_CROWDSEC_NGINX_LUA === 'true',
    upstreamHealth: view.effective.UPSTREAM_HEALTH_ON_SAVE === 'true',
    smtpSecure: view.effective.SMTP_SECURE === 'true',
  };
}

function StartedWith({ value }: { value: string | null | undefined }) {
  const { t } = useTranslation();
  return (
    <p className="text-xs text-muted-foreground">
      {value
        ? t('maintenance.hostFlags.startedWith', { value })
        : t('maintenance.hostFlags.startedUnset')}
    </p>
  );
}

export function HostFlagsCard() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<HostFlagForm | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['system-config', 'host-flags'],
    queryFn: async () => {
      const res = await systemConfigService.getHostFlags();
      if (!res.success || !res.data) {
        throw new Error(res.message || 'Failed to load host flags');
      }
      return res.data;
    },
  });

  useEffect(() => {
    if (data) setForm(toForm(data));
  }, [data]);

  const save = useMutation({
    mutationFn: () => {
      if (!form) throw new Error('Host flags are still loading');
      return systemConfigService.updateHostFlags(overridesFromForm(form, data?.boot ?? {}));
    },
    onSuccess: (res) => {
      if (!res.success) {
        toast.error(res.message || t('maintenance.hostFlags.toastFailed'));
        return;
      }
      toast.success(t('maintenance.hostFlags.toastSaved'));
      queryClient.invalidateQueries({ queryKey: ['system-config', 'host-flags'] });
    },
    onError: (err: unknown) => {
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { message?: string } } }).response?.data?.message
          : undefined;
      toast.error(msg || t('maintenance.hostFlags.toastFailed'));
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('maintenance.hostFlags.title')}</CardTitle>
        <CardDescription>{t('maintenance.hostFlags.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading && <p className="text-sm text-muted-foreground">{t('maintenance.hostFlags.loading')}</p>}
        {isError && <p className="text-sm text-muted-foreground">{t('maintenance.hostFlags.loadFailed')}</p>}
        {data && form && (
          <form
            className="space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate();
            }}
          >
            <div className="flex items-center justify-between gap-4 rounded-md border border-border px-3 py-3">
              <div>
                <div className="text-sm font-medium">{t('maintenance.hostFlags.containerized')}</div>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.containerizedHint')}</p>
              </div>
              <span className="text-sm text-muted-foreground">
                {data.containerized
                  ? t('maintenance.hostFlags.containerizedYes')
                  : t('maintenance.hostFlags.containerizedNo')}
              </span>
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="host-flag-product">{t('maintenance.hostFlags.productUpdate')}</Label>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.productUpdateHint')}</p>
                <StartedWith value={data.boot.ENABLE_WEB_SYSTEM_UPDATE} />
              </div>
              <Switch
                id="host-flag-product"
                checked={form.productUpdate}
                onCheckedChange={(checked) => setForm({ ...form, productUpdate: checked })}
              />
            </div>

            <div className="space-y-2">
              <Label>{t('maintenance.hostFlags.hostCommands')}</Label>
              <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.hostCommandsHint')}</p>
              <StartedWith value={data.boot.WARDEN_ALLOW_HOST_UPDATE} />
              <Select
                value={form.hostCommands}
                onValueChange={(value) => setForm({ ...form, hostCommands: value as HostCommandMode })}
              >
                <SelectTrigger className="w-full max-w-md">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="follow">{t('maintenance.hostFlags.follow')}</SelectItem>
                  <SelectItem value="allow">{t('maintenance.hostFlags.allow')}</SelectItem>
                  <SelectItem value="plan">{t('maintenance.hostFlags.plan')}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="host-flag-remote">{t('maintenance.hostFlags.gitRemote')}</Label>
              <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.gitRemoteHint')}</p>
              <StartedWith value={data.boot.UPDATE_GIT_REMOTE} />
              <Input
                id="host-flag-remote"
                className="max-w-md"
                value={form.gitRemote}
                placeholder="origin"
                onChange={(event) => setForm({ ...form, gitRemote: event.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="host-flag-branch">{t('maintenance.hostFlags.gitBranch')}</Label>
              <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.gitBranchHint')}</p>
              <StartedWith value={data.boot.UPDATE_GIT_BRANCH} />
              <Input
                id="host-flag-branch"
                className="max-w-md"
                value={form.gitBranch}
                placeholder="main"
                onChange={(event) => setForm({ ...form, gitBranch: event.target.value })}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="host-flag-stash">{t('maintenance.hostFlags.noStash')}</Label>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.noStashHint')}</p>
                <StartedWith value={data.boot.UPDATE_GIT_NO_STASH} />
              </div>
              <Switch
                id="host-flag-stash"
                checked={form.noStash}
                onCheckedChange={(checked) => setForm({ ...form, noStash: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="host-flag-nft">{t('maintenance.hostFlags.nft')}</Label>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.nftHint')}</p>
                <StartedWith value={data.boot.NFT_APPLY_DISABLED} />
              </div>
              <Switch
                id="host-flag-nft"
                checked={form.nftDisabled}
                onCheckedChange={(checked) => setForm({ ...form, nftDisabled: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="host-flag-lua">{t('maintenance.hostFlags.crowdsec')}</Label>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.crowdsecHint')}</p>
                <StartedWith value={data.boot.ENABLE_CROWDSEC_NGINX_LUA} />
              </div>
              <Switch
                id="host-flag-lua"
                checked={form.crowdsecLua}
                onCheckedChange={(checked) => setForm({ ...form, crowdsecLua: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="host-flag-health">{t('maintenance.hostFlags.upstreamHealth')}</Label>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.upstreamHealthHint')}</p>
                <StartedWith value={data.boot.UPSTREAM_HEALTH_ON_SAVE} />
              </div>
              <Switch
                id="host-flag-health"
                checked={form.upstreamHealth}
                onCheckedChange={(checked) => setForm({ ...form, upstreamHealth: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="host-flag-smtp">{t('maintenance.hostFlags.smtpSecure')}</Label>
                <p className="text-xs text-muted-foreground">{t('maintenance.hostFlags.smtpSecureHint')}</p>
                <StartedWith value={data.boot.SMTP_SECURE} />
              </div>
              <Switch
                id="host-flag-smtp"
                checked={form.smtpSecure}
                onCheckedChange={(checked) => setForm({ ...form, smtpSecure: checked })}
              />
            </div>

            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
              {t('maintenance.hostFlags.save')}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
