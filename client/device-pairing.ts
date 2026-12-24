export type PairedDevice = {
  deviceId: string;
  businessId: string;
  outletId: string;
  role: 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen';
  deviceLabel: string;
};
export type StoredDeviceCredential = {
  cloudApiBaseUrl?: string;
  businessSlug?: string;
  token: string;
  tokenType: 'Bearer';
  expiresAt: string;
  device: PairedDevice;
};

/**
 * Native host contract. Implement this with the platform keystore/keychain
 * (Android Keystore, iOS Keychain, or an equivalent OS-backed secure-storage
 * plugin). Do not implement this contract with localStorage or IndexedDB.
 */
export interface NativeSecureStorageBridge {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface DeviceCredentialStore {
  get(deviceId: string): Promise<StoredDeviceCredential | null>;
  set(credential: StoredDeviceCredential): Promise<void>;
  remove(deviceId: string): Promise<void>;
}

const KEY_PREFIX = 'restaurant-pos.local-hub.device.';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,128}$/;

export class NativeDeviceCredentialStore implements DeviceCredentialStore {
  constructor(private readonly bridge: NativeSecureStorageBridge) {}

  async get(deviceId: string): Promise<StoredDeviceCredential | null> {
    const raw = await this.bridge.get(this.key(deviceId));
    if (raw === null) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('secure_device_credential_corrupt'); }
    if (!isCredential(parsed) || parsed.device.deviceId !== deviceId) {
      throw new Error('secure_device_credential_invalid');
    }
    return parsed;
  }

  async set(credential: StoredDeviceCredential): Promise<void> {
    if (!isCredential(credential)) throw new TypeError('device credential is invalid');
    await this.bridge.set(this.key(credential.device.deviceId), JSON.stringify(credential));
  }

  async remove(deviceId: string): Promise<void> {
    await this.bridge.remove(this.key(deviceId));
  }

  private key(deviceId: string): string {
    if (!deviceId || deviceId.length > 128 || /[\u0000-\u001f]/.test(deviceId)) {
      throw new TypeError('device ID is invalid');
    }
    return KEY_PREFIX + deviceId;
  }
}

function isCredential(value: unknown): value is StoredDeviceCredential {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<StoredDeviceCredential>;
  const device = item.device;
  const hasCloudApi = typeof item.cloudApiBaseUrl === 'string' && typeof item.businessSlug === 'string';
  const cloudApiValid = item.cloudApiBaseUrl === undefined && item.businessSlug === undefined ||
    hasCloudApi && (() => {
      try {
        const url = new URL(item.cloudApiBaseUrl!);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
          !url.username && !url.password && !url.search && !url.hash &&
          /^[a-z0-9-]{2,80}$/.test(item.businessSlug!);
      } catch { return false; }
    })();
  return cloudApiValid && typeof item.token === 'string' && TOKEN_PATTERN.test(item.token) &&
    item.tokenType === 'Bearer' && typeof item.expiresAt === 'string' &&
    Number.isFinite(Date.parse(item.expiresAt)) && !!device &&
    typeof device.deviceId === 'string' && typeof device.businessId === 'string' &&
    typeof device.outletId === 'string' &&
    ['owner', 'manager', 'cashier', 'waiter', 'kitchen'].includes(device.role) &&
    typeof device.deviceLabel === 'string';
}

export type PairingClientOptions = {
  hubUrl: string;
  fetcher?: typeof fetch;
  credentials: DeviceCredentialStore;
};

export class DevicePairingClient {
  private readonly fetcher: typeof fetch;
  private readonly hubUrl: URL;

  constructor(private readonly options: PairingClientOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.hubUrl = new URL(options.hubUrl);
    const localDevelopment = this.hubUrl.hostname === 'localhost' ||
      this.hubUrl.hostname === '127.0.0.1' || this.hubUrl.hostname === '[::1]';
    if (this.hubUrl.protocol !== 'https:' && !localDevelopment) {
      throw new TypeError('local hub pairing requires HTTPS');
    }
    if (this.hubUrl.username || this.hubUrl.password || this.hubUrl.search || this.hubUrl.hash) {
      throw new TypeError('local hub URL must not contain credentials, query or fragment');
    }
  }

  async pair(pairingCode: string, deviceLabel?: string): Promise<PairedDevice> {
    const code = pairingCode.trim();
    if (!/^[A-Za-z0-9_-]{40,50}$/.test(code)) throw new TypeError('pairing code is invalid');
    const response = await this.fetcher(new URL('/v1/pair/exchange', this.hubUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        pairingCode: code,
        ...(deviceLabel?.trim() ? { deviceLabel: deviceLabel.trim().slice(0, 80) } : {}),
      }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = body && typeof body === 'object' && 'error' in body &&
        typeof (body as { error: unknown }).error === 'string'
        ? (body as { error: string }).error : `pairing_failed_${response.status}`;
      throw new Error(message);
    }
    if (!isCredential(body)) throw new Error('pairing_response_invalid');

    // Persist to the native OS keystore before reporting the device as paired.
    // If secure storage fails, do not fall back to browser storage.
    await this.options.credentials.set(body);
    return body.device;
  }

  async credential(deviceId: string): Promise<StoredDeviceCredential | null> {
    const credential = await this.options.credentials.get(deviceId);
    if (!credential) return null;
    if (Date.parse(credential.expiresAt) <= Date.now()) {
      await this.options.credentials.remove(deviceId);
      return null;
    }
    return credential;
  }

  async forget(deviceId: string): Promise<void> {
    await this.options.credentials.remove(deviceId);
  }
}

type BarcodeDetectorLike = {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
};
type BarcodeDetectorConstructor = new (options?: { formats: string[] }) => BarcodeDetectorLike;

function barcodeDetector(): BarcodeDetectorLike {
  const Constructor = (globalThis as typeof globalThis & {
    BarcodeDetector?: BarcodeDetectorConstructor;
  }).BarcodeDetector;
  if (!Constructor) throw new Error('qr_scanning_not_supported_use_manual_code');
  return new Constructor({ formats: ['qr_code'] });
}

/** Start camera QR scanning; returns a stop function for component cleanup. */
export async function scanPairingQr(
  video: HTMLVideoElement,
  onCode: (code: string) => void,
): Promise<() => void> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('camera_unavailable_use_manual_code');
  const detector = barcodeDetector();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' } },
    });
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error
      ? String((error as { name: unknown }).name) : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      throw new Error('Camera permission denied. Allow Camera for Restaurant POS in Android Settings, then try scanning again.');
    }
    if (name === 'SecurityError') {
      throw new Error('Camera access is blocked because the app is not running in a secure context. Reinstall the current HTTPS-enabled POS build.');
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      throw new Error('No camera was found. Enter the one-time pairing code manually.');
    }
    throw error;
  }
  video.srcObject = stream;
  await video.play();
  let stopped = false;
  let frame = 0;
  const stop = () => {
    stopped = true;
    cancelAnimationFrame(frame);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };
  const tick = async () => {
    if (stopped) return;
    try {
      const codes = await detector.detect(video);
      const value = codes.find((item) => typeof item.rawValue === 'string')?.rawValue?.trim();
      if (value && /^[A-Za-z0-9_-]{40,50}$/.test(value)) {
        stop();
        onCode(value);
        return;
      }
    } catch { /* camera frames can be temporarily undecodable */ }
    if (!stopped) frame = requestAnimationFrame(() => { void tick(); });
  };
  frame = requestAnimationFrame(() => { void tick(); });
  return stop;
}

export type PairingScreenOptions = {
  client: DevicePairingClient;
  onPaired?: (device: PairedDevice) => void;
};

/**
 * Framework-neutral accessible pairing screen. The native host must inject
 * DevicePairingClient with NativeDeviceCredentialStore backed by its OS vault.
 */
export function mountDevicePairingScreen(root: HTMLElement, options: PairingScreenOptions): () => void {
  const document = root.ownerDocument;
  const section = document.createElement('section');
  section.setAttribute('aria-labelledby', 'device-pairing-title');
  section.className = 'pos-device-pairing';
  section.innerHTML = `
    <h2 id="device-pairing-title">Pair this POS device</h2>
    <p>Scan the one-time QR code from your restaurant hub, or enter its pairing code.</p>
    <label>Device name <input name="deviceLabel" maxlength="80" autocomplete="off" placeholder="e.g. Front counter tablet"></label>
    <label>One-time pairing code <input name="pairingCode" maxlength="50" autocomplete="off" spellcheck="false" inputmode="text"></label>
    <div class="pos-pairing-actions">
      <button type="button" data-action="scan">Scan QR code</button>
      <button type="submit" form="pos-pairing-form">Pair device</button>
    </div>
    <form id="pos-pairing-form" novalidate></form>
    <video data-role="scanner" playsinline muted hidden aria-label="Camera QR scanner"></video>
    <p data-role="status" role="status" aria-live="polite"></p>
    <div data-role="device" hidden></div>
  `;
  const form = section.querySelector<HTMLFormElement>('#pos-pairing-form')!;
  const label = section.querySelector<HTMLInputElement>('input[name="deviceLabel"]')!;
  const code = section.querySelector<HTMLInputElement>('input[name="pairingCode"]')!;
  const status = section.querySelector<HTMLElement>('[data-role="status"]')!;
  const video = section.querySelector<HTMLVideoElement>('[data-role="scanner"]')!;
  const devicePanel = section.querySelector<HTMLElement>('[data-role="device"]')!;
  const pairButton = section.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  let stopScanner: (() => void) | undefined;
  let disposed = false;

  const setStatus = (message: string) => { status.textContent = message; };
  const handlePair = async (event: Event) => {
    event.preventDefault();
    if (disposed || pairButton.disabled) return;
    pairButton.disabled = true;
    setStatus('Pairing device…');
    try {
      const device = await options.client.pair(code.value, label.value);
      if (disposed) return;
      devicePanel.hidden = false;
      devicePanel.textContent = `Paired: ${device.deviceLabel} · ${device.role} · ${device.outletId}`;
      code.value = '';
      setStatus('Device paired. Credential saved in protected device storage.');
      options.onPaired?.(device);
    } catch (error) {
      if (!disposed) setStatus(error instanceof Error ? error.message : 'Pairing failed.');
    } finally {
      if (!disposed) pairButton.disabled = false;
    }
  };
  form.addEventListener('submit', handlePair);
  section.querySelector<HTMLButtonElement>('[data-action="scan"]')!.addEventListener('click', async () => {
    if (disposed) return;
    try {
      stopScanner?.();
      video.hidden = false;
      setStatus('Opening camera…');
      stopScanner = await scanPairingQr(video, (scanned) => {
        code.value = scanned;
        video.hidden = true;
        setStatus('QR code captured. Confirm the device name, then pair.');
      });
      setStatus('Point the camera at the hub pairing QR code.');
    } catch (error) {
      video.hidden = true;
      setStatus(error instanceof Error ? error.message : 'QR scanner unavailable; enter the code manually.');
    }
  });
  root.replaceChildren(section);
  return () => {
    disposed = true;
    stopScanner?.();
    form.removeEventListener('submit', handlePair);
    root.replaceChildren();
  };
}
