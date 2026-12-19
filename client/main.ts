import { mountPosApplication } from './app-shell';

const root = document.querySelector<HTMLElement>('#pos-root');
if (!root) throw new Error('POS application root is missing');
mountPosApplication(root);
