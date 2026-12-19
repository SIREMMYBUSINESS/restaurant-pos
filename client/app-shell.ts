import { CapacitorNativeSecureStorageBridge } from './native-secure-storage';
import { DevicePairingClient, NativeDeviceCredentialStore, mountDevicePairingScreen } from './device-pairing';

const styles = `
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #172554; background: #f8fafc; }
* { box-sizing: border-box; }
body { margin: 0; }
.pos-shell { max-width: 760px; margin: 0 auto; padding: 24px; }
.pos-shell header { border-bottom: 1px solid #cbd5e1; margin-bottom: 24px; padding-bottom: 16px; }
.pos-shell h1 { margin: 0 0 6px; font-size: 1.5rem; }
.pos-shell p { line-height: 1.5; }
.pos-device-pairing { display: grid; gap: 16px; }
.pos-device-pairing label { display: grid; gap: 6px; font-weight: 600; }
.pos-device-pairing input { width: 100%; padding: 12px; border: 1px solid #94a3b8; border-radius: 8px; font: inherit; }
.pos-pairing-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.pos-pairing-actions button { padding: 11px 16px; border: 0; border-radius: 8px; background: #172554; color: white; font: inherit; cursor: pointer; }
.pos-device-pairing video { width: 100%; max-width: 420px; border-radius: 12px; }
.pos-notice { padding: 14px; border: 1px solid #f59e0b; border-radius: 8px; background: #fffbeb; }
`;

export function mountPosApplication(root: HTMLElement): () => void {
  const style = root.ownerDocument.createElement('style');
  style.textContent = styles;
  const shell = root.ownerDocument.createElement('div');
  shell.className = 'pos-shell';
  const header = root.ownerDocument.createElement('header');
  const heading = root.ownerDocument.createElement('h1');
  heading.textContent = 'Restaurant POS';
  const subtitle = root.ownerDocument.createElement('p');
  subtitle.textContent = 'Device setup · Local kitchen hub';
  header.append(heading, subtitle);
  const content = root.ownerDocument.createElement('section');
  shell.append(header, content);
  root.replaceChildren(style, shell);

  if (!CapacitorNativeSecureStorageBridge.isAvailable()) {
    const notice = root.ownerDocument.createElement('div');
    notice.className = 'pos-notice';
    notice.setAttribute('role', 'status');
    notice.textContent = 'Device pairing is unavailable in a browser. This browser build does not persist hub credentials. Open the installed Android or iOS app with native secure storage enabled to pair this device.';
    content.replaceChildren(notice);
    return () => root.replaceChildren();
  }

  const form = root.ownerDocument.createElement('form');
  form.className = 'pos-device-pairing';
  form.innerHTML = `
    <h2>Connect to your restaurant hub</h2>
    <p>Enter the HTTPS hub address advertised on your restaurant LAN. Use the hub hostname, not a fixed DHCP address.</p>
    <label>Hub address <input name="hubUrl" type="url" required placeholder="https://restaurant-hub.local:4318" autocomplete="url"></label>
    <button type="submit">Continue to device pairing</button>
    <p role="status" aria-live="polite"></p>
  `;
  content.replaceChildren(form);
  const status = form.querySelector<HTMLElement>('[role="status"]')!;
  let disposePairing: (() => void) | undefined;
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const value = new FormData(form).get('hubUrl');
    if (typeof value !== 'string') return;
    try {
      const url = new URL(value.trim());
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('Enter an HTTPS hub URL without credentials, query or fragment.');
      }
      const client = new DevicePairingClient({
        hubUrl: url.toString(),
        credentials: new NativeDeviceCredentialStore(new CapacitorNativeSecureStorageBridge()),
      });
      disposePairing?.();
      const pairingRoot = root.ownerDocument.createElement('div');
      content.replaceChildren(pairingRoot);
      disposePairing = mountDevicePairingScreen(pairingRoot, {
        client,
        onPaired: () => { subtitle.textContent = 'Device setup · Paired'; },
      });
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Unable to start pairing.';
    }
  };
  form.addEventListener('submit', submit);
  return () => {
    disposePairing?.();
    form.removeEventListener('submit', submit);
    root.replaceChildren();
  };
}
