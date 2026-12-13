import { afterEach, describe, expect, it, vi } from 'vitest';
import { emulatorConfig, firebaseConfig } from './index.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('firebase-config shell', () => {
  it('targets the provisioned project', () => {
    expect(firebaseConfig.projectId).toBe('klartext-b836c');
    expect(firebaseConfig.apiKey).toBeTruthy();
    expect(firebaseConfig.appId).toBeTruthy();
    expect(firebaseConfig.storageBucket).toContain('klartext-b836c');
  });

  it('pins the emulator ports from the storage decision', () => {
    expect(emulatorConfig).toEqual({
      host: 'localhost',
      auth: { port: 9099 },
      firestore: { port: 8080 },
      storage: { port: 9199 },
    });
  });

  it('honors the emulator host environment variables firebase emulators:exec exports', async () => {
    vi.stubEnv('FIREBASE_AUTH_EMULATOR_HOST', '127.0.0.1:8360');
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', '127.0.0.1:8160');
    vi.stubEnv('FIREBASE_STORAGE_EMULATOR_HOST', '127.0.0.1:8460');
    vi.resetModules();

    const fresh = await import('./index.js');

    expect(fresh.emulatorConfig).toEqual({
      host: '127.0.0.1',
      auth: { port: 8360 },
      firestore: { port: 8160 },
      storage: { port: 8460 },
    });
  });
});
