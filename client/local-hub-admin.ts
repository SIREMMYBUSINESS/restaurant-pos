import { registerPlugin } from '@capacitor/core';
import QRCode from 'qrcode';

type HubState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
type HubStatus = { state: HubState; lastError?: string; lanHosting: boolean; hubUrl: string; certificateFingerprint?: string };
type PairingResult = {
  pairing: { code: string; role: string; deviceLabel: string; expiresAt: string };
  certificateFingerprint: string;
  hubUrl: string;
  qrPayload: string;
};
type HubDevice = {
  deviceId: string; role: string; deviceLabel: string; createdAt: string;
  lastSeenAt?: string | null; revokedAt?: string | null;
};
type AdminScope = {
  apiBaseUrl: string; businessSlug: string; staffUserId: string; outletId: string; pin: string;
};
interface LocalHubPlugin {
  start(options: AdminScope & { deviceLabel: string }): Promise<{ state: HubState; message?: string }>;
  stop(): Promise<{ state: HubState }>;
  getStatus(): Promise<HubStatus>;
  createPairingCode(options: AdminScope & { role: string; deviceLabel: string; ttlSeconds: number }): Promise<PairingResult>;
  listDevices(options: AdminScope): Promise<{ devices: HubDevice[] }>;
  revokeDevice(options: AdminScope & { deviceId: string }): Promise<{ status: string; deviceId: string }>;
}
const LocalHub = registerPlugin<LocalHubPlugin>('LocalHub');

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document, tag: K, text?: string, className?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function mountLocalHubAdministration(root: HTMLElement, onBack: () => void): () => void {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  let disposed = false;
  let poll: number | undefined;
  let expiryTimer: number | undefined;
  const section = element(doc, 'section');
  section.setAttribute('aria-labelledby', 'local-hub-admin-title');
  const title = element(doc, 'h2', 'Local hub administration'); title.id = 'local-hub-admin-title';
  section.append(title);
  const back = element(doc, 'button', 'Back to device pairing');
  back.type = 'button'; back.addEventListener('click', onBack); section.append(back);

  const status = element(doc, 'p', 'Checking local hub status…', 'pos-status');
  status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  section.append(status);
  const hubAddress = element(doc, 'p', 'Hub address: not running', 'pos-status');
  const fingerprint = element(doc, 'p', 'TLS certificate fingerprint: unavailable', 'pos-status');
  section.append(hubAddress, fingerprint);

  const form = element(doc, 'form');
  form.append(element(doc, 'h3', 'Owner / manager authorization'));
  const fields: Record<string, HTMLInputElement> = {};
  const addInput = (name: string, labelText: string, type = 'text', autocomplete: HTMLInputElement['autocomplete'] = 'off') => {
    const label = element(doc, 'label', labelText);
    const input = element(doc, 'input');
    input.name = name; input.type = type; input.required = true; input.autocomplete = autocomplete;
    label.append(input); form.append(label); fields[name] = input;
  };
  addInput('apiBaseUrl', 'Cloud POS API HTTPS address', 'url', 'off');
  addInput('businessSlug', 'Business slug');
  addInput('staffUserId', 'Owner / manager staff user ID');
  addInput('outletId', 'Outlet ID');
  addInput('pin', 'Owner / manager PIN (6–12 digits)', 'password', 'current-password');
  fields.pin.inputMode = 'numeric'; fields.pin.pattern = '[0-9]{6,12}';
  addInput('deviceLabel', 'Hub device label');
  fields.apiBaseUrl.placeholder = 'https://your-pos-api.example';
  fields.deviceLabel.value = 'Kitchen hub';
  const actions = element(doc, 'div', undefined, 'pos-row');
  const start = element(doc, 'button', 'Start Hub'); start.type = 'button';
  const stop = element(doc, 'button', 'Stop Hub'); stop.type = 'button';
  stop.className = 'pos-secondary';
  actions.append(start, stop); form.append(actions);
  section.append(form);

  const pairing = element(doc, 'form');
  pairing.append(element(doc, 'h3', 'Create one-time device pairing code'));
  const roleLabel = element(doc, 'label', 'Device role');
  const role = element(doc, 'select'); role.name = 'role';
  for (const [value, label] of [['waiter','Waiter'],['kitchen','Kitchen display'],['cashier','Cashier'],['manager','Manager'],['owner','Owner']]) {
    const option = element(doc, 'option', label); option.value = value; role.append(option);
  }
  roleLabel.append(role); pairing.append(roleLabel);
  const targetLabel = element(doc, 'label', 'New device label');
  const target = element(doc, 'input'); target.required = true; target.maxLength = 80; target.value = 'Kitchen display';
  targetLabel.append(target); pairing.append(targetLabel);
  const ttlLabel = element(doc, 'label', 'Code validity');
  const ttl = element(doc, 'select');
  for (const [value,label] of [['60','1 minute'],['180','3 minutes'],['300','5 minutes']]) {
    const option = element(doc, 'option', label); option.value = value; ttl.append(option);
  }
  ttl.value = '180'; ttlLabel.append(ttl); pairing.append(ttlLabel);
  const generate = element(doc, 'button', 'Generate pairing code'); generate.type = 'submit';
  pairing.append(generate);
  const codePanel = element(doc, 'div'); codePanel.className = 'pos-card'; codePanel.hidden = true;
  const codeText = element(doc, 'p', ''); codeText.className = 'pos-status';
  const qr = element(doc, 'img'); qr.alt = 'One-time pairing QR code'; qr.width = 260; qr.height = 260;
  const expires = element(doc, 'p', '');
  const regenerate = element(doc, 'button', 'Regenerate code (invalidates previous code)'); regenerate.type = 'button';
  codePanel.append(qr, codeText, expires, regenerate); pairing.append(codePanel);
  section.append(pairing);

  const devicePanel = element(doc, 'section');
  devicePanel.append(element(doc, 'h3', 'Paired devices'));
  const refresh = element(doc, 'button', 'Refresh device list'); refresh.type = 'button';
  const deviceList = element(doc, 'div'); deviceList.className = 'pos-grid';
  devicePanel.append(refresh, deviceList); section.append(devicePanel);

  const scope = (): AdminScope => ({
    apiBaseUrl: fields.apiBaseUrl.value.trim(),
    businessSlug: fields.businessSlug.value.trim(),
    staffUserId: fields.staffUserId.value.trim(),
    outletId: fields.outletId.value.trim(),
    pin: fields.pin.value,
  });
  const validate = (): AdminScope => {
    const value = scope();
    const url = new URL(value.apiBaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Use a valid HTTPS cloud API address without credentials, query or fragment.');
    }
    if (!/^[0-9]{6,12}$/.test(value.pin)) throw new Error('Enter the fresh 6–12 digit owner/manager PIN.');
    for (const key of ['businessSlug','staffUserId','outletId'] as const) if (!value[key]) throw new Error('Complete the business, staff and outlet fields.');
    return value;
  };
  const setStatus = (message: string, warning = false) => {
    status.textContent = message;
    status.className = warning ? 'pos-status pos-pending' : 'pos-status';
  };
  const updateStatus = async () => {
    try {
      const result = await LocalHub.getStatus();
      if (disposed) return;
      setStatus('Hub state: ' + result.state.toUpperCase() + (result.lastError ? ' · ' + result.lastError : ''));
      hubAddress.textContent = 'Hub HTTPS address: ' + (result.hubUrl || 'not running');
      fingerprint.textContent = 'TLS certificate fingerprint: ' + (result.certificateFingerprint || 'unavailable');
      start.disabled = result.state === 'running' || result.state === 'starting';
      stop.disabled = result.state !== 'running' && result.state !== 'starting';
      generate.disabled = result.state !== 'running';
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to read native hub status.', true);
    }
  };
  const loadDevices = async () => {
    try {
      const result = await LocalHub.listDevices(validate());
      deviceList.replaceChildren();
      if (!result.devices.length) deviceList.append(element(doc, 'p', 'No devices have paired with this hub.'));
      for (const device of result.devices) {
        const card = element(doc, 'article', undefined, 'pos-card');
        card.append(element(doc, 'strong', device.deviceLabel + ' · ' + device.role));
        card.append(element(doc, 'p', 'Device ID: ' + device.deviceId));
        card.append(element(doc, 'p', device.revokedAt ? 'Revoked' : 'Status: active'));
        if (device.lastSeenAt) card.append(element(doc, 'p', 'Last seen: ' + new Date(device.lastSeenAt).toLocaleString()));
        if (!device.revokedAt) {
          const revoke = element(doc, 'button', 'Revoke device'); revoke.type = 'button';
          revoke.addEventListener('click', async () => {
            revoke.disabled = true;
            try { await LocalHub.revokeDevice({ ...validate(), deviceId: device.deviceId }); await loadDevices(); }
            catch (error) { setStatus(error instanceof Error ? error.message : 'Device revocation failed.', true); revoke.disabled = false; }
          });
          card.append(revoke);
        }
        deviceList.append(card);
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not load paired devices.', true);
    }
  };
  const createCode = async () => {
    generate.disabled = true;
    try {
      const result = await LocalHub.createPairingCode({
        ...validate(), role: role.value, deviceLabel: target.value.trim(),
        ttlSeconds: Number(ttl.value),
      });
      const png = await QRCode.toDataURL(result.pairing.code, { width: 260, margin: 2, errorCorrectionLevel: 'M' });
      if (disposed) return;
      qr.src = png;
      codeText.textContent = 'One-time code: ' + result.pairing.code;
      codePanel.hidden = false;
      const expiresAt = Date.parse(result.pairing.expiresAt);
      const updateExpiry = () => {
        const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
        expires.textContent = remaining ? 'Expires in ' + remaining + ' seconds. The previous unused code is invalidated whenever a new code is generated.' : 'Code expired. Generate a new code before pairing.';
        generate.disabled = remaining === 0;
        if (!remaining && expiryTimer !== undefined) { view?.clearInterval(expiryTimer); expiryTimer = undefined; }
      };
      if (expiryTimer !== undefined) view?.clearInterval(expiryTimer);
      updateExpiry();
      expiryTimer = view?.setInterval(updateExpiry, 1000);
      setStatus('Pairing code created. Share it only with the intended device.');
      hubAddress.textContent = 'Hub HTTPS address: ' + result.hubUrl;
      fingerprint.textContent = 'TLS certificate fingerprint: ' + result.certificateFingerprint;
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not create pairing code.', true);
    } finally {
      if (!disposed) generate.disabled = false;
      await updateStatus();
    }
  };
  start.addEventListener('click', async () => {
    start.disabled = true;
    try {
      await LocalHub.start({ ...validate(), deviceLabel: fields.deviceLabel.value.trim() || 'Local hub' });
      setStatus('Hub start requested. Waiting for the secure LAN listener…');
      await updateStatus();
      await loadDevices();
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Hub could not start.', true); }
    finally { if (!disposed) await updateStatus(); }
  });
  stop.addEventListener('click', async () => {
    stop.disabled = true;
    try { await LocalHub.stop(); await updateStatus(); }
    catch (error) { setStatus(error instanceof Error ? error.message : 'Hub could not stop.', true); }
    finally { if (!disposed) await updateStatus(); }
  });
  pairing.addEventListener('submit', event => { event.preventDefault(); void createCode(); });
  regenerate.addEventListener('click', () => { void createCode(); });
  refresh.addEventListener('click', () => { void loadDevices(); });
  root.replaceChildren(section);
  void updateStatus();
  poll = view?.setInterval(() => { void updateStatus(); }, 2500);
  return () => {
    disposed = true;
    if (poll !== undefined) view?.clearInterval(poll);
    if (expiryTimer !== undefined) view?.clearInterval(expiryTimer);
    root.replaceChildren();
  };
}
