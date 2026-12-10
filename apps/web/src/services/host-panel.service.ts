import api from './api';
import type { ApiResponse } from '@/types';

export interface HostCommandResult {
  command: string;
  executed: boolean;
  output: string;
  logFile?: string;
  scheduled?: boolean;
  runId?: string;
}

export interface HostOverview {
  load1: number;
  load5: number;
  load15: number;
  totalMemory: number;
  freeMemory: number;
  uptime: number;
  hostname?: string;
  os?: string;
  kernel?: string;
  cpuModel?: string;
  rootFreeBytes?: number | null;
  rootTotalBytes?: number | null;
}

export interface AptPending {
  name: string;
  installed: string;
  candidate: string;
}

export interface AptHistoryRecord {
  startDate: string;
  commandline: string;
  install: string;
  upgrade: string;
  remove: string;
}

export interface HostAptView {
  command: string;
  pending: AptPending[];
  pendingOutput: string;
  holds: string[];
  history: AptHistoryRecord[];
}

export interface HostAddress {
  family: string;
  local: string;
  prefixlen: number | null;
  scope: string;
}

export interface HostInterface {
  name: string;
  operstate: string;
  mtu: number | null;
  mac: string;
  flags: string[];
  addresses: HostAddress[];
}

export interface HostRoute {
  destination: string;
  via: string;
  dev: string;
  protocol: string;
}

export interface HostNetworkView {
  command: string;
  interfaces: HostInterface[];
  routes: HostRoute[];
  dns: { nameservers: string[]; search: string[]; options: string[] };
}

export interface MountRow {
  filesystem: string;
  mount: string;
  size: number;
  used: number;
  available: number;
  percent: string;
  inodes: number | null;
  inodesUsed: number | null;
  inodesFree: number | null;
  inodePercent: string | null;
}

export interface BlockDevice {
  name: string;
  size: number | null;
  type: string;
  fstype: string | null;
  mountpoint: string | null;
  children: BlockDevice[];
}

export interface HostDiskView {
  command: string;
  mounts: MountRow[];
  devices: BlockDevice[];
}

export interface ServiceRow {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
  since?: string;
}

export interface HostServiceView {
  command: string;
  units: ServiceRow[];
}

export interface HostUpgradeLog {
  content: string;
  path: string;
  exists: boolean;
  truncated: boolean;
}

async function get<T>(url: string): Promise<ApiResponse<T>> {
  const response = await api.get(url);
  return response.data;
}

async function post<T>(url: string, body: unknown, timeout: number): Promise<ApiResponse<T>> {
  const response = await api.post(url, body, { timeout });
  return response.data;
}

export const hostPanelService = {
  getOverview: () => get<HostOverview>('/system-config/host/overview'),
  getApt: () => get<HostAptView>('/system-config/host/apt'),
  refreshApt: () => post<HostCommandResult>('/system-config/host/apt-update', {}, 200_000),
  cleanCache: () => post<HostCommandResult>('/system-config/host/cache-clean', {}, 60_000),
  changePackage: (action: 'install' | 'remove', name: string) =>
    post<HostCommandResult>('/system-config/host/package', { action, name }, 620_000),
  changeHold: (action: 'hold' | 'unhold', name: string) =>
    post<HostCommandResult>('/system-config/host/hold', { action, name }, 60_000),
  fullUpgrade: () => post<HostCommandResult>('/system-config/host/full-upgrade', {}, 60_000),
  fullUpgradeLog: () => get<HostUpgradeLog>('/system-config/host/full-upgrade-log'),
  getNetwork: () => get<HostNetworkView>('/system-config/host/network'),
  changeInterface: (action: 'add' | 'del', name: string, cidr: string) =>
    post<HostCommandResult>('/system-config/host/interface', { action, name, cidr }, 60_000),
  changeRoute: (action: 'add' | 'del', destination: string, via: string, dev?: string) =>
    post<HostCommandResult>('/system-config/host/route', { action, destination, via, dev: dev || undefined }, 60_000),
  getDisks: () => get<HostDiskView>('/system-config/host/disks'),
  growPartition: (disk: string, partition: string) =>
    post<HostCommandResult>('/system-config/host/partition', { disk, partition, action: 'grow' }, 60_000),
  getServices: () => get<HostServiceView>('/system-config/host/services'),
  changeService: (action: 'start' | 'stop' | 'restart', unit: string) =>
    post<HostCommandResult>('/system-config/host/service', { action, unit }, 60_000),
  changePower: (action: 'reboot' | 'poweroff') =>
    post<HostCommandResult>('/system-config/host/power', { action }, 60_000),
};
