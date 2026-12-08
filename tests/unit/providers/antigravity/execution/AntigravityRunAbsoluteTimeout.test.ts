import '@/providers';

import { TestDurableStorage } from '@test/unit/core/persistence/TestDurableStorage';

import { ExecutionKernelHost } from '@/app/execution/ExecutionKernelHost';
import type { StreamChunk } from '@/core/types';
import type { ManagedAcpClient, ManagedAcpClientFactory } from '@/providers/acp/execution/ManagedAcpClient';
import type { AcpSessionNotification } from '@/providers/acp/types';
import type { AntigravityProcessRunner } from '@/providers/antigravity/execution/AntigravityExecutionBackend';
import { AntigravityExecution } from '@/providers/antigravity/execution/AntigravityExecutionComposition';
import { updateAntigravityProviderSettings } from '@/providers/antigravity/settings';

describe('Antigravity runAbsoluteTimeoutMinutes wiring', () => {
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
    jest.restoreAllMocks();
  });

  function createPlugin(runAbsoluteTimeoutMinutes: number): any {
    const settings: Record<string, unknown> = {
      permissionMode: 'full_access',
      runAbsoluteTimeoutMinutes,
      savedProviderPermissionMode: { antigravity: 'full_access' },
      settingsProvider: 'antigravity',
      systemPrompt: '',
    };
    updateAntigravityProviderSettings(settings, {
      enabled: true,
      visibleModels: ['Gemini 4 Argon (Medium)'],
    });
    return {
      settings,
      app: { vault: { adapter: { basePath: '/vault' } } },
      getResolvedProviderCliPath: () => process.platform === 'win32' ? 'C:\\Tools\\agy.exe' : '/usr/local/bin/agy',
      recordDebugLog: () => undefined,
      saveSettings: async () => undefined,
      getAllViews: () => [],
    };
  }

  async function harness(options: { acp: boolean; runAbsoluteTimeoutMinutes: number }) {
    const factory: ManagedAcpClientFactory = {
      create: async () => {
        let notify: ((notification: AcpSessionNotification) => void) | undefined;
        const client: ManagedAcpClient = {
          initialize: async () => undefined,
          newSession: async () => ({
            sessionId: 'agy-native-1',
            configOptions: [],
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            models: {
              currentModelId: 'gemini-4-argon-medium',
              availableModels: [{ modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' }],
            },
          }),
          loadSession: async request => ({ sessionId: request.sessionId }),
          prompt: async request => {
            notify?.({
              sessionId: request.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done.' },
              },
            });
            return { stopReason: 'end_turn' };
          },
          setConfigOption: async () => ({ configOptions: [] }),
          setMode: async () => ({}),
          setModel: async () => ({}),
          cancel: () => undefined,
          onSessionNotification: listener => {
            notify = listener;
            return () => { notify = undefined; };
          },
          onConnectionLost: () => () => undefined,
          close: async () => 'confirmed',
        };
        return client;
      },
    };
    const host = new ExecutionKernelHost({
      storage: new TestDurableStorage(),
      scheduler: { setTimeout: () => undefined, clearTimeout: () => undefined },
    });
    const plugin = createPlugin(options.runAbsoluteTimeoutMinutes);
    const execution = new AntigravityExecution(plugin, host.registry, async () => ({
      acp: options.acp,
      addDir: false,
      printTimeout: false,
      streamJson: false,
    }));
    const printRunner: AntigravityProcessRunner = {
      start: () => ({
        started: Promise.resolve(),
        completed: Promise.resolve({ exitCode: 0, stdout: 'Print answer.', stderr: '' }),
        outputLimitExceeded: new Promise(() => undefined),
        confirmTerminated: async () => true,
        terminate: async () => 'confirmed',
      }),
    };
    host.registerBackend(execution.createBackendRegistration(printRunner, factory));
    await host.start();
    cleanup.push(async () => { await execution.dispose(); await host.dispose(); });
    return { plugin, runtime: execution.createRuntime() };
  }

  async function drain(chunks: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
    const collected: StreamChunk[] = [];
    for await (const chunk of chunks) collected.push(chunk);
    return collected;
  }

  function recordedDelays(spy: jest.SpyInstance): number[] {
    return spy.mock.calls.map(call => call[1]).filter((delay): delay is number => typeof delay === 'number');
  }

  it('arms the ACP turn ceiling from runAbsoluteTimeoutMinutes and updates on subsequent turns', async () => {
    const setTimeoutSpy = jest.spyOn(window, 'setTimeout');
    const { plugin, runtime } = await harness({ acp: true, runAbsoluteTimeoutMinutes: 60 });

    await drain(runtime.query(runtime.prepareTurn({ text: 'First turn.' })));
    const firstTurnDelays = recordedDelays(setTimeoutSpy);
    expect(firstTurnDelays).toContain(60 * 60_000);
    expect(firstTurnDelays).not.toContain(30 * 60_000);

    setTimeoutSpy.mockClear();
    plugin.settings.runAbsoluteTimeoutMinutes = 90;

    await drain(runtime.query(runtime.prepareTurn({ text: 'Second turn.' })));
    const secondTurnDelays = recordedDelays(setTimeoutSpy);
    expect(secondTurnDelays).toContain(90 * 60_000);
    expect(secondTurnDelays).not.toContain(60 * 60_000);
  });

  it('arms no ACP absolute turn ceiling when runAbsoluteTimeoutMinutes is 0', async () => {
    const setTimeoutSpy = jest.spyOn(window, 'setTimeout');
    const { runtime } = await harness({ acp: true, runAbsoluteTimeoutMinutes: 0 });

    await drain(runtime.query(runtime.prepareTurn({ text: 'Unlimited turn.' })));
    const delays = recordedDelays(setTimeoutSpy);
    expect(delays).toContain(10 * 60_000);
    expect(delays.filter(delay => delay > 10 * 60_000)).toEqual([]);
  });

  it('arms the print-mode fallback ceiling from runAbsoluteTimeoutMinutes and honours 0', async () => {
    const setTimeoutSpy = jest.spyOn(window, 'setTimeout');
    const { plugin, runtime } = await harness({ acp: false, runAbsoluteTimeoutMinutes: 60 });

    await drain(runtime.query(runtime.prepareTurn({ text: 'Print turn with 60m ceiling.' })));
    const sixtyMinDelays = recordedDelays(setTimeoutSpy);
    expect(sixtyMinDelays).toContain(60 * 60_000);
    expect(sixtyMinDelays).not.toContain(30 * 60_000);

    setTimeoutSpy.mockClear();
    plugin.settings.runAbsoluteTimeoutMinutes = 0;

    await drain(runtime.query(runtime.prepareTurn({ text: 'Print turn with no ceiling.' })));
    const unlimitedDelays = recordedDelays(setTimeoutSpy);
    expect(unlimitedDelays).toContain(10 * 60_000);
    expect(unlimitedDelays.filter(delay => delay > 10 * 60_000)).toEqual([]);
  });
});
