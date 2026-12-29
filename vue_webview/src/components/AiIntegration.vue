<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useVsCodeStore } from '@/stores/useVsCodeStore';
import { ARDUINO_MESSAGES, type AiSetupClient } from '@shared/messages';

const store = useVsCodeStore();
const state = computed(() => store.aiIntegration);
const busy = computed(() => store.aiActionPending || !!state.value?.busy);
const setupDisabled = computed(() => busy.value || state.value?.status !== 'ready');
const clientSetup = computed(() => state.value?.clientSetup);
const clientNames: Record<AiSetupClient, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  copilot: 'Copilot',
};
const statusTitle = computed(() => {
  if (!state.value) { return 'Checking AI integration...'; }
  switch (state.value.status) {
    case 'disabled': return 'Disabled';
    case 'waiting': return 'Not yet available';
    case 'connecting': return 'Starting AI integration...';
    case 'ready': return 'Ready in VS Code';
    case 'error': return 'AI integration needs attention';
  }
});
const statusType = computed<'success' | 'error' | 'info'>(() =>
  state.value?.status === 'error' ? 'error' : state.value?.status === 'ready' ? 'success' : 'info'
);
const actionError = computed(() =>
  state.value?.status === 'error' && state.value.message === store.aiIntegrationError
    ? '' : store.aiIntegrationError
);
const statusMessage = computed(() => state.value?.message === actionError.value ? '' : state.value?.message);

function setEnabled(enabled: boolean | null) {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_SET_ENABLED, errorMessage: '', payload: enabled === true });
}

function setup(client: AiSetupClient) {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_SETUP_CLIENT, errorMessage: '', payload: client });
}

function copyTestPrompt() {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT, errorMessage: '', payload: '' });
}

function openFirmwareTestSettings() {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_OPEN_FIRMWARE_TEST_SETTINGS, errorMessage: '', payload: '' });
}

function showInstructions() {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_SHOW_SETUP, errorMessage: '', payload: '' });
}

onMounted(() => {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_GET_STATE, errorMessage: '', payload: '' });
});
</script>

<template>
  <v-container data-testid="ai-integration">
    <v-responsive>
      <v-row align="center" class="mt-1 ml-5 mb-5">
        <v-icon icon="mdi-robot-outline" aria-hidden="true" />
        <span class="text-h4 font-weight-bold ml-5">AI integration</span>
      </v-row>
      <v-alert v-if="actionError"
        type="error" variant="tonal" density="compact" class="mb-4" role="alert" data-testid="ai-action-error">
        {{ actionError }}
      </v-alert>
      <div v-if="busy" class="mb-4" role="status" data-testid="ai-busy">
        <v-progress-linear indeterminate color="primary" aria-label="Updating AI integration" />
        <span class="text-caption">Applying AI integration changes...</span>
      </div>
      <v-card rounded="lg">
        <v-card-title>Assistant access</v-card-title>
        <v-card-text>
          <p class="text-body-2">Let assistants inspect and compile your Arduino projects without extension approval prompts.</p>
          <v-switch
            :model-value="state?.enabled ?? false"
            :disabled="busy || !state"
            color="success"
            label="Enable AI integration"
            hide-details
            class="mt-2"
            data-testid="ai-enable"
            @update:model-value="setEnabled"
          />
          <p class="text-body-2 text-medium-emphasis mb-4">
            VS Code remembers this setting across restarts. Trusted sketches reconnect automatically when Arduino CLI is ready.
          </p>
          <v-alert :type="statusType" variant="tonal" density="compact" data-testid="ai-status" role="status">
            <v-alert-title>{{ statusTitle }}</v-alert-title>
            <span v-if="statusMessage">{{ statusMessage }}</span>
          </v-alert>
        </v-card-text>
      </v-card>

      <v-card rounded="lg" class="mt-6">
        <v-card-title>Firmware tests</v-card-title>
        <v-card-text>
          <p class="text-body-1 mb-2" data-testid="ai-firmware-status" role="status">
            Serial test requests are {{ state?.firmwareTestsEnabled ? 'allowed' : 'disabled' }} in user settings.
          </p>
          <p class="text-body-2 mb-3">
            With AI integration enabled, assistants can listen for available tests. Allowing requests lets them run
            named tests on compatible developer firmware without another extension prompt. Tests can affect attached hardware.
          </p>
          <v-btn :disabled="busy" variant="tonal" data-testid="ai-firmware-settings" @click="openFirmwareTestSettings">
            Open firmware test settings
          </v-btn>
        </v-card-text>
      </v-card>

      <v-card rounded="lg" class="mt-6">
        <v-card-title>Client setup</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">
            <template v-if="state?.isWsl">
              Run your client in this <strong>WSL distribution</strong> under the same Linux user.
              Setup updates the Linux configuration for Codex or Claude Code. Use Copilot in this WSL window.
            </template>
            <template v-else>
              Codex or Claude Code setup updates the selected client's user configuration with the bridge paths.
              Copilot uses VS Code's MCP support.
            </template>
            Your AI client's own tool approval settings still apply.
          </p>
          <div class="d-flex flex-wrap ga-2">
            <v-btn :disabled="setupDisabled" variant="tonal" data-testid="ai-setup-codex" @click="setup('codex')">
              Set up Codex
            </v-btn>
            <v-btn :disabled="setupDisabled" variant="tonal" data-testid="ai-setup-claude" @click="setup('claude')">
              Set up Claude Code
            </v-btn>
            <v-btn :disabled="setupDisabled" variant="tonal" data-testid="ai-setup-copilot" @click="setup('copilot')">
              Use with Copilot
            </v-btn>
            <v-btn :disabled="busy || !state" variant="text" data-testid="ai-show-setup" @click="showInstructions">
              Manual setup instructions
            </v-btn>
          </div>
          <p v-if="state?.enabled && !state.nativeMcpAvailable && clientSetup?.client !== 'copilot'"
            class="text-body-2 text-medium-emphasis mt-3">
            Automatic Copilot registration is unavailable. Use the manual instructions if your VS Code supports MCP.
          </p>

          <template v-if="state?.status === 'ready'">
            <v-divider class="my-4" />
            <h3 class="text-subtitle-1 font-weight-bold" data-testid="ai-client-next-step">
              {{ clientSetup ? "Finish setup in " + clientNames[clientSetup.client] : "Test the connection" }}
            </h3>
            <p v-if="clientSetup?.configPath" class="text-body-2 text-medium-emphasis mt-2 text-break">
              Configuration saved to <code>{{ clientSetup.configPath }}</code>
            </p>
            <p v-if="clientSetup?.client === 'codex'" class="text-body-2 mt-2">
              <template v-if="state.isWsl">
                Reload this WSL window to restart the Codex extension, or restart the Codex CLI inside WSL.
              </template>
              <template v-else>
                In Codex desktop, open <strong>Settings &gt; MCP servers</strong> and restart Arduino Maker Workshop.
                If the server is missing, quit and reopen Codex. If you use the Codex IDE extension or CLI, restart that client.
              </template>
            </p>
            <p v-else-if="clientSetup?.client === 'claude'" class="text-body-2 mt-2">
              Start a new {{ state.isWsl ? 'WSL' : 'local' }} Claude Code session and run <code>/mcp</code> to check that Arduino Maker Workshop is connected.
            </p>
            <p v-else-if="clientSetup?.client === 'copilot'" class="text-body-2 mt-2">
              <template v-if="state.nativeMcpAvailable && !clientSetup.manual">
                In <strong>MCP: List Servers</strong>, find Arduino Maker Workshop and start it if needed.
                Then enable its tools in Copilot. Use the manual setup instructions if the server is missing from the picker.
              </template>
              <template v-else-if="state.nativeMcpAvailable">
                Follow the manual setup instructions opened in VS Code. After adding Arduino Maker Workshop, start it and
                enable its tools in Copilot.
              </template>
              <template v-else>
                Use the manual setup instructions if your VS Code supports MCP. Update VS Code if MCP commands are unavailable.
              </template>
            </p>
            <p class="text-body-2 mt-2">
              Paste the test prompt into your client. Check that Arduino Maker Workshop's MCP tool ran and returned the
              intended sketch path and any selected board or profile.
            </p>
            <div class="d-flex flex-wrap align-center ga-2 mt-3">
              <v-btn :disabled="busy" variant="tonal" data-testid="ai-copy-test-prompt" @click="copyTestPrompt">
                Copy test prompt
              </v-btn>
              <span v-if="store.aiTestPromptCopied" class="text-body-2" role="status">Test prompt copied.</span>
            </div>
            <details class="mt-4 text-body-2">
              <summary>Connection troubleshooting</summary>
              <p class="mt-2">
                If the client cannot find the server, check its configuration and restart the client. In Claude Code, use
                <code>/mcp</code> to check for a project setting that overrides the user configuration.
              </p>
              <p class="mt-2">
                If the server lists no sketches, open and trust your sketch and wait for <strong>Ready in VS Code</strong>.
                Check that the client points to the same VS Code profile as the sketch window.
              </p>
              <p v-if="state.isWsl" class="mt-2">
                If a VS Code Server update changes the runtime path, run client setup again in WSL.
              </p>
              <p class="mt-2">
                If the server cannot connect to or authenticate the sketch window, run <strong>Developer: Reload Window</strong>
                in that VS Code window and try the test prompt again.
              </p>
            </details>
          </template>
        </v-card-text>
      </v-card>
    </v-responsive>
  </v-container>
</template>
