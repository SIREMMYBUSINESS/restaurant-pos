import { Capacitor } from '@capacitor/core';
import { KeychainAccess, SecureStorage } from '@aparajita/capacitor-secure-storage';
import type { NativeSecureStorageBridge } from './device-pairing';

/**
 * Native-only adapter. The upstream plugin's web implementation uses
 * unencrypted localStorage, so this adapter refuses to initialize on web.
 */
export class CapacitorNativeSecureStorageBridge implements NativeSecureStorageBridge {
  private initialized = false;

  static isAvailable(): boolean {
    return Capacitor.isNativePlatform() &&
      (Capacitor.getPlatform() === 'ios' || Capacitor.getPlatform() === 'android');
  }

  private async initialize(): Promise<void> {
    if (!CapacitorNativeSecureStorageBridge.isAvailable()) {
      throw new Error('native_secure_storage_unavailable_browser_pairing_disabled');
    }
    if (this.initialized) return;
    await SecureStorage.setKeyPrefix('restaurant-pos.local-hub.');
    await SecureStorage.setDefaultKeychainAccess(KeychainAccess.whenUnlockedThisDeviceOnly);
    // Never synchronize hub bearer credentials through iCloud Keychain.
    await SecureStorage.setSynchronize(false);
    this.initialized = true;
  }

  async get(key: string): Promise<string | null> {
    await this.initialize();
    return SecureStorage.getItem(key);
  }

  async set(key: string, value: string): Promise<void> {
    await this.initialize();
    await SecureStorage.setItem(key, value);
  }

  async remove(key: string): Promise<void> {
    await this.initialize();
    await SecureStorage.removeItem(key);
  }
}
