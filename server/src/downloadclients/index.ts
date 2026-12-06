import type { ClientConfig, ClientType, DownloadClientAdapter, FetchLike } from './types';
import { QBittorrentAdapter } from './qbittorrent';
import { SabnzbdAdapter } from './sabnzbd';
import { NzbgetAdapter } from './nzbget';
import { TransmissionAdapter } from './transmission';
import { DelugeAdapter } from './deluge';

export * from './types';
export { infoHashFromMagnet, infoHashFromTorrent } from './torrent-util';

export function createAdapter(type: ClientType, cfg: ClientConfig, fetchImpl: FetchLike = fetch): DownloadClientAdapter {
  switch (type) {
    case 'qbittorrent': return new QBittorrentAdapter(cfg, fetchImpl);
    case 'sabnzbd': return new SabnzbdAdapter(cfg, fetchImpl);
    case 'nzbget': return new NzbgetAdapter(cfg, fetchImpl);
    case 'transmission': return new TransmissionAdapter(cfg, fetchImpl);
    case 'deluge': return new DelugeAdapter(cfg, fetchImpl);
    default: throw new Error(`Unknown download client type: ${type as string}`);
  }
}

interface FieldDef { name: string; label: string; type: 'text' | 'password' | 'number' | 'checkbox'; required?: boolean }
const base = (extra: FieldDef[]): FieldDef[] => [{ name: 'url', label: 'URL', type: 'text', required: true }, { name: 'urlBase', label: 'URL Base', type: 'text' }, ...extra, { name: 'category', label: 'Category / Label', type: 'text', required: true }];
export const CLIENT_DEFINITIONS: { type: ClientType; label: string; protocol: 'torrent' | 'usenet'; fields: FieldDef[] }[] = [
  { type: 'qbittorrent', label: 'qBittorrent', protocol: 'torrent', fields: base([{ name: 'username', label: 'Username', type: 'text' }, { name: 'password', label: 'Password', type: 'password' }]) },
  { type: 'sabnzbd', label: 'SABnzbd', protocol: 'usenet', fields: base([{ name: 'apiKey', label: 'API Key', type: 'password', required: true }]) },
  { type: 'nzbget', label: 'NZBGet', protocol: 'usenet', fields: base([{ name: 'username', label: 'Username', type: 'text' }, { name: 'password', label: 'Password', type: 'password' }]) },
  { type: 'transmission', label: 'Transmission', protocol: 'torrent', fields: base([{ name: 'username', label: 'Username', type: 'text' }, { name: 'password', label: 'Password', type: 'password' }]) },
  { type: 'deluge', label: 'Deluge', protocol: 'torrent', fields: base([{ name: 'password', label: 'Web UI Password', type: 'password' }]) },
];
