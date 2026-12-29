<script setup lang="ts">
import { useVsCodeStore } from '../stores/useVsCodeStore';
import { computed, watch, onMounted, ref } from 'vue';
import { ARDUINO_ERRORS, ARDUINO_MESSAGES, ArduinoExtensionChannelName, DEFAULT_PROFILE, PortSettings, PROFILES_STATUS, YAML_FILENAME } from '@shared/messages';
import { useRouter } from 'vue-router'
import { routerBoardSelectionName } from '@/router';
import arduinoImage from '@/assets/extension_icon.png';
import { getAvailablePorts, resolvePortValue } from '@/utilities/utils';

// Keep the URL in script to avoid vue-tsc treating its // as a template comment.
const buildProfilesTutorialUrl = 'https://youtu.be/i0gzop0k6yY';
const router = useRouter()
const store = useVsCodeStore();
const cliStatus = computed(() => store.projectStatus?.cli_status);
const cliLabel = computed(() => {
  switch (cliStatus.value?.source) {
    case 'bundled': return 'Built-in CLI';
    case 'system': return 'System CLI';
    case 'configured': return 'Configured CLI';
    default: return 'Arduino CLI';
  }
});
const aiAvailability = computed(() => {
  switch (store.aiIntegration?.status) {
    case 'disabled': return 'Disabled';
    case 'waiting': return 'Not yet available';
    case 'connecting': return 'Starting...';
    case 'ready': return 'Ready in VS Code';
    case 'error': return 'Needs attention';
    default: return 'Checking availability...';
  }
});
const portSelected = ref('');
const shouldSyncPort = ref(false);
const sketchName = ref("");
const useProgrammer = ref(store.projectInfo?.useProgrammer ?? false);
type ProgrammerOption = { id: string; name: string; platform: string };
const programmer = ref<ProgrammerOption | null>(null);
const optimize_for_debug = ref(false);
const monitorPortSettings = ref({ port: "", baudRate: 115200, lineEnding: "\r\n", dataBits: 8, parity: "none", stopBits: "one" });
const selectedBuildProfile = ref("");
const portsAvailable = computed(() => getAvailablePorts(store));
const isProfileActive = computed(() => store.sketchProject?.buildProfileStatus === PROFILES_STATUS.ACTIVE);
const monitorAfterUploadLabels = {
  always: 'Always',
  resume: 'Resume if previously running',
  never: 'Never',
};

function openSerialMonitorSettings() {
  store.sendMessage({ command: ARDUINO_MESSAGES.OPEN_SERIAL_MONITOR_SETTINGS, errorMessage: '', payload: '' });
}

const canBurnBootloader = computed(() =>
  !!store.projectInfo?.board &&
  !!programmer.value?.id &&
  store.compileInProgress === ''
);
const canGenerateCortexDebugConfiguration = computed(() =>
  !!store.projectInfo?.board &&
  !!programmer.value?.id &&
  store.compileInProgress === ''
);

// This is a macOS-specific thing. The upload port is on /dev/cu.* and the serial port is on /dev/tty.*
const serialPortsAvailable = computed(() => getAvailablePorts(store).map((p: any) => {
  const value = p.value.replace("/dev/cu.", "/dev/tty.");
  const title = p.title.replace("/dev/cu.", "/dev/tty.");
  return { ...p, value, title };
}));

function updatePortSettings(
  { settings }: {
    settings: PortSettings;
    profile_name: string;
  }
) {
  store.sendMessage({
    command: ARDUINO_MESSAGES.SET_MONITOR_PORT_SETTINGS,
    errorMessage: "",
    payload: JSON.stringify(settings),
  });
}

function changeStatusBuildProfile() {
  const status = store.sketchProject?.buildProfileStatus;
  switch (status) {
    case PROFILES_STATUS.ACTIVE:
      store.sendMessage({ command: ARDUINO_MESSAGES.SET_STATUS_BUILD_PROFILE, errorMessage: '', payload: PROFILES_STATUS.INACTIVE });
      break;
    case PROFILES_STATUS.INACTIVE:
      store.sendMessage({ command: ARDUINO_MESSAGES.SET_STATUS_BUILD_PROFILE, errorMessage: '', payload: PROFILES_STATUS.ACTIVE });
      break;
  }
}

function getStoredMonitorPortSettings() {
  if (store.projectInfo?.monitorPortSettings) {
    monitorPortSettings.value.port = resolvePortValue(
      serialPortsAvailable.value,
      store.projectInfo?.monitorPortSettings.port ?? ""
    );
    monitorPortSettings.value.baudRate = store.projectInfo?.monitorPortSettings.baudRate ?? 115200;
    monitorPortSettings.value.lineEnding = store.projectInfo?.monitorPortSettings.lineEnding ?? "\r\n";
    monitorPortSettings.value.dataBits = store.projectInfo?.monitorPortSettings.dataBits ?? 8;
    monitorPortSettings.value.parity = store.projectInfo?.monitorPortSettings.parity ?? "none";
    monitorPortSettings.value.stopBits = store.projectInfo?.monitorPortSettings.stopBits ?? "one";
  }
}

function createNewSketch() {
  store.sendMessage({ command: ARDUINO_MESSAGES.CLI_CREATE_NEW_SKETCH, errorMessage: "", payload: sketchName.value });
}

function openWorkspaceFolder() {
  store.sendMessage({ command: ARDUINO_MESSAGES.OPEN_WORKSPACE_FOLDER, errorMessage: "", payload: "" });
}

function refreshPorts() {
  store.boardConnected = null;
  store.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_CONNECTED, errorMessage: "", payload: "" });
}

function burnBootloader() {
  store.sendMessage({ command: ARDUINO_MESSAGES.CLI_BURN_BOOTLOADER, errorMessage: "", payload: "" });
}

function generateCortexDebugConfiguration() {
  store.sendMessage({ command: ARDUINO_MESSAGES.CLI_GENERATE_CORTEX_DEBUG_CONFIGURATION, errorMessage: "", payload: "" });
}

function startGeneratedCortexDebug() {
  store.sendMessage({ command: ARDUINO_MESSAGES.CLI_START_CORTEX_DEBUG, errorMessage: "", payload: "" });
}

function setPortSelected(value: string, syncToProject: boolean) {
  shouldSyncPort.value = syncToProject;
  portSelected.value = value;
}

function onPortSelected() {
  shouldSyncPort.value = true;
}

const profileStatusInformation = computed(() => {
  const status = store.sketchProject?.buildProfileStatus;
  switch (status) {
    case PROFILES_STATUS.ACTIVE:
      return {
        title: 'Build Profiles Active',
        color: 'success',
        text: `The build profiles ${YAML_FILENAME} are active, it will be used in the compilation/build process`,
        button: 'Deactivate',
        tooltip: 'Deactivate the build profiles',
        showAppend: true,
      };
    case PROFILES_STATUS.INACTIVE:
      return {
        title: 'Build Profiles Inactive',
        color: 'warning',
        text: `The build profiles ${YAML_FILENAME} are inactive`,
        button: 'Activate',
        tooltip: 'Activate the build profiles',
        showAppend: true,
      };
    case PROFILES_STATUS.NOT_AVAILABLE:
      return {
        title: 'No Build Profile defined',
        color: 'error',
        text: `No build profiles (${YAML_FILENAME}) found`,
        showAppend: true,
      };
    default:
      return null;
  }
});

watch(() => store.projectStatus?.status, (newStatus, previousStatus) => {
  // Only the initial status request needs a follow-up. Live refreshes include project info.
  if (previousStatus === undefined && newStatus == ARDUINO_ERRORS.NO_ERRORS) {
    store.sendMessage({ command: ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO, errorMessage: "", payload: "" });
  }
});

watch(() => store.boardOptions?.programmers, (list) => {
  if (list && list.length > 0) {
    const savedId = store.projectInfo?.programmer;
    const match = savedId ? list.find((p: any) => p.id === savedId) : null;
    programmer.value = match ?? list[0];
  } else {
    programmer.value = null;
  }
}, { deep: true });

watch(programmer, (newStatus) => {
  if (newStatus?.id && newStatus.id !== store.projectInfo?.programmer) {
    store.sendMessage({ command: ARDUINO_MESSAGES.SET_PROGRAMMER, errorMessage: "", payload: newStatus.id });
  }
});
watch(useProgrammer, (newStatus) => {
  if (store.projectInfo && newStatus !== store.projectInfo.useProgrammer) {
    store.sendMessage({ command: ARDUINO_MESSAGES.SET_USE_PROGRAMMER, errorMessage: "", payload: newStatus });
  }
});
watch(() => store.projectInfo?.programmer, (newId) => {
  const list: any[] | undefined = store.boardOptions?.programmers as any;
  if (newId && list && list.length > 0) {
    const match = list.find((p: any) => p.id === newId);
    if (match) {
      programmer.value = match;
    }
  }
});
watch(optimize_for_debug, (newStatus) => {
  if (store.projectInfo && newStatus !== store.projectInfo.optimize_for_debug) {
    store.projectInfo.optimize_for_debug = newStatus;
    store.sendMessage({ command: ARDUINO_MESSAGES.SET_OPTIMIZE_FOR_DEBUG, errorMessage: "", payload: newStatus });
  }
});

watch(
  [() => store.boardConnected, () => store.projectInfo, () => store.sketchProject?.buildProfileStatus],
  ([boardConnected, projectInfo]) => {
    if (boardConnected) {
      const availableOptions = portsAvailable.value;
      const availableValues = availableOptions.map((option) => option.value);
      const projectPort = projectInfo?.port ?? "";
      const monitorPort = projectInfo?.monitorPortSettings?.port ?? "";
      const preferredPort = projectPort || monitorPort;
      const projectPortValue = resolvePortValue(availableOptions, projectPort);
      const projectPortNeedsSync = !!projectPort && projectPortValue !== projectPort && availableValues.includes(projectPortValue);
      const preferredValue = resolvePortValue(availableOptions, preferredPort);
      const preferredPortIsValid = !!preferredValue && availableValues.includes(preferredValue) && preferredValue !== "COM1";
      const preferFromMonitor = !projectPort && !!monitorPort;
      const shouldSyncPreferred = preferFromMonitor || projectPortNeedsSync;

      if (isProfileActive.value) {
        if (preferredValue && portSelected.value !== preferredValue) {
          setPortSelected(preferredValue, false);
        }
      } else {
        if (preferredPortIsValid) {
          if (portSelected.value !== preferredValue) {
            setPortSelected(preferredValue, shouldSyncPreferred);
          }
        } else {
          const currentSelected = resolvePortValue(availableOptions, portSelected.value);
          const currentIsValid = !!currentSelected && availableValues.includes(currentSelected);
          if (!currentIsValid) {
            if (availableOptions.length > 0) {
              const defaultPort = availableOptions.find((port) => port.value !== "COM1") || availableOptions[0];
              setPortSelected(defaultPort?.value ?? "", true);
            } else {
              setPortSelected("", false);
            }
          }
        }
      }
    }
    if (projectInfo) {
      useProgrammer.value = projectInfo.useProgrammer;
      optimize_for_debug.value = projectInfo.optimize_for_debug;
      selectedBuildProfile.value = projectInfo.compile_profile;

    }
    if (projectInfo?.monitorPortSettings) {
      getStoredMonitorPortSettings();
    }
  },
  { immediate: true }
);

const buildProfileOptions = computed(() => {
  const profiles = store.sketchProject?.yaml?.profiles || {};
  const names = Object.keys(profiles);
  return store.sketchProject?.yaml?.default_profile
    ? [DEFAULT_PROFILE, ...names]
    : names;
});

watch(
  [buildProfileOptions, () => store.projectInfo?.compile_profile],
  ([options, compileProfile]) => {
    if (!options.length) return;

    // Exit early if compileProfile is not yet set (undefined/null)
    if (compileProfile === undefined || compileProfile === null) return;
    selectedBuildProfile.value = compileProfile;
  },
  { immediate: true }
);

watch(selectedBuildProfile, (newProfile) => {
  if (!newProfile) return;
  if (newProfile !== store.projectInfo?.compile_profile) {
    store.sendMessage({
      command: ARDUINO_MESSAGES.SET_COMPILE_PROFILE,
      errorMessage: '',
      payload: newProfile,
    });
  }
});


watch(() => store.projectInfo?.monitorPortSettings, (newMonitorPortSettings) => {
  getStoredMonitorPortSettings();
});

watch((portSelected), (newPort) => {
  if (!store.projectInfo || isProfileActive.value) {
    shouldSyncPort.value = false;
    return;
  }
  if (newPort && shouldSyncPort.value && newPort !== store.projectInfo.port) {
    store.sendMessage({ command: ARDUINO_MESSAGES.SET_PORT, errorMessage: "", payload: newPort });
  }
  shouldSyncPort.value = false;
});

onMounted(() => {
  store.sendMessage({ command: ARDUINO_MESSAGES.AI_GET_STATE, errorMessage: '', payload: '' });
  store.sendMessage({ command: ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS, errorMessage: "", payload: "" });
  store.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_CONNECTED, errorMessage: "", payload: "" });
  store.sendMessage({ command: ARDUINO_MESSAGES.GET_BUILD_PROFILES, errorMessage: '', payload: '' });

  getStoredMonitorPortSettings();
});
</script>
<template>
  <v-container>
    <v-responsive>
      <v-row align="center" class="mt-1 ml-5">
        <img :src="arduinoImage" height="75" alt="Arduino Home" />
        <span class="text-h4 font-weight-bold ml-5">Arduino Maker Workshop</span>
      </v-row>
      <v-row class="mt-4">
        <v-col cols="12">
          <v-alert v-if="store.projectStatus?.status == ARDUINO_ERRORS.CLI_NOT_WORKING || cliStatus?.VersionString === ''" type="error">
            <v-alert-title>CLI unavailable</v-alert-title>
            The Arduino CLI is not responding. See the "{{ ArduinoExtensionChannelName }}" output window for details.
          </v-alert>
          <div v-else-if="cliStatus?.VersionString" class="text-right" data-testid="cli-version" :title="cliStatus.executablePath">
            {{ cliLabel }} v{{ cliStatus.VersionString }} ({{ cliStatus.Date }})
          </div>
          <v-alert v-if="store.projectStatus?.status == ARDUINO_ERRORS.CONFIG_FILE_PROBLEM" type="error">
            <v-alert-title>Arduino Config File Problem</v-alert-title>
            A problem occured initializing the Arduino config file, see the "{{ ArduinoExtensionChannelName }}" output
            window for more information
          </v-alert>
          <v-alert
            v-if="store.projectStatus?.status == ARDUINO_ERRORS.NO_WORKSPACE"
            type="warning"
            variant="tonal"
            class="mb-4"
            data-testid="no-workspace-alert"
          >
            <v-alert-title>No workspace folder open</v-alert-title>
            Open a folder before using Arduino Maker Workshop. Compile, upload, board selection, and sketch setup need a
            VS Code workspace folder.
            <template #append>
              <v-btn @click="openWorkspaceFolder">
                Open Folder
              </v-btn>
            </template>
          </v-alert>
          <v-alert
            v-if="store.projectStatus?.status == ARDUINO_ERRORS.NO_INO_FILES"
            type="info"
            variant="tonal"
            class="mb-4"
          >
            <v-alert-title>No sketch folder found</v-alert-title>
            Compile, upload, and board actions stay disabled until you open a sketch folder
            (the `.ino` file name must match the folder name) or create one here.
            <template #text>
              <div class="mt-3">
                <v-text-field label="Sketch Name" v-model="sketchName" />
                <v-btn @click="createNewSketch" :disabled="sketchName.trim().length == 0">
                  Create New Sketch
                </v-btn>
                <v-btn variant="text" class="ml-2" @click="openWorkspaceFolder">
                  Open Folder
                </v-btn>
              </div>
            </template>
          </v-alert>
          <v-card rounded="lg" color="ai-banner" variant="flat" class="mb-4" data-testid="ai-home-summary">
            <v-card-text class="d-flex flex-wrap align-center ga-3">
              <v-icon icon="mdi-robot-outline" aria-hidden="true" />
              <div class="flex-grow-1">
                <div class="text-subtitle-1">AI integration: {{ aiAvailability }}</div>
                <div class="text-body-2 text-medium-emphasis">Let assistants inspect and compile your Arduino projects.</div>
              </div>
              <v-btn variant="text" :to="{ name: 'ai-integration' }" data-testid="ai-manage">
                Manage AI integration
              </v-btn>
            </v-card-text>
          </v-card>
          <v-row class="mb-2" v-if="store.projectStatus?.status == ARDUINO_ERRORS.NO_ERRORS">
            <v-col cols="12" v-if="profileStatusInformation">
              <v-card color="primary" prepend-icon="mdi-application-array-outline" rounded="lg" class="pa-4">
                <template #title>
                  <span class="text-h6 font-weight-bold">Sketch Project File</span>
                </template>
                <template #subtitle>
                  <div class="text-wrap">
                    Provides support for reproducible builds through the use of build profile
                  </div>
                  <div text-class="text-wrap">
                    A profile is a complete description of all the resources needed to build a sketch. The sketch
                  </div>
                </template>
                <v-alert variant="tonal" border="start" :border-color="profileStatusInformation.color">
                  {{ profileStatusInformation.text }}

                  <template #title>
                    {{ profileStatusInformation.title }}
                    <v-tooltip location="top">
                      <template #activator="{ props }">
                        <v-btn v-bind="props" icon variant="text" @click="$router.push({ name: 'profiles-manager' })">
                          <v-icon>mdi-arrow-right</v-icon>
                        </v-btn>
                      </template>
                      <span>Open Profiles Manager</span>
                    </v-tooltip>
                  </template>

                  <template #text>
                    <div class="mt-3" v-if="store.sketchProject?.buildProfileStatus === PROFILES_STATUS.ACTIVE">
                      <v-select v-model="selectedBuildProfile" :items="buildProfileOptions"
                        label="Compile/Build with Profile" style="max-width: 300px" density="comfortable" />
                    </div>
                  </template>

                  <template v-if="profileStatusInformation.showAppend" #append>
                    <v-tooltip location="top" v-if="profileStatusInformation.button">
                      <template #activator="{ props }">
                        <v-btn @click="changeStatusBuildProfile" v-bind="props" 
                          :disabled="store.profileUpdating !== ''">
                          {{ profileStatusInformation.button }}
                        </v-btn>
                      </template>
                      <span>{{ profileStatusInformation.tooltip }}</span>
                    </v-tooltip>
                    <!-- Tutorial Icon -->
                    <v-tooltip location="top">
                      <template #activator="{ props }">
                        <v-btn icon variant="text" v-bind="props" :href="buildProfilesTutorialUrl"
                          target="_blank" class="ml-2">
                          <v-icon>mdi-open-in-new</v-icon>
                        </v-btn>
                      </template>
                      <span>See the tutorial</span>
                    </v-tooltip>
                  </template>
                </v-alert>

              </v-card>
            </v-col>
          </v-row>

          <v-card v-if="store.projectStatus?.status == ARDUINO_ERRORS.NO_ERRORS && store.projectInfo?.board"
            class="pa-4" color="primary" prepend-icon="mdi-cog" rounded="lg">
            <template #title>
              <span class="text-h6 font-weight-bold">Sketch Configuration</span>
            </template>

            <template #subtitle>
              <div class="text-wrap">
                This is your current Arduino standard configuration (without build profiles)
              </div>
              <div text-class="text-wrap">
                It is helpful to create build profiles easily
              </div>
            </template>
            <v-text-field data-testid="board-name" label="Board" :model-value="store.boardOptions?.name" readonly>
              <template v-slot:loader>
                <v-progress-linear :active="!store.boardOptions?.name" height="2" indeterminate></v-progress-linear>
              </template>
              <template v-if="store.boardOptions?.name" v-slot:append>
                <v-btn @click="router.push({ name: routerBoardSelectionName })" icon="mdi-pencil"
                  variant="text"></v-btn>
              </template>
            </v-text-field>
            <v-select data-testid="upload-port" :disabled="!store.boardConnected?.detected_ports || isProfileActive"
              v-model="portSelected" @update:modelValue="onPortSelected"
              :items="portsAvailable" item-title="title" item-value="value" density="compact" label="Upload Port"
              :hint="isProfileActive ? 'Upload port is managed by the active build profile.' : ''" :persistent-hint="isProfileActive">
              <template v-slot:loader>
                <v-progress-linear :active="!store.boardConnected?.detected_ports" height="2"
                  indeterminate></v-progress-linear>
              </template>
              <template v-if="store.boardConnected?.detected_ports" v-slot:append>
                <v-btn @click="refreshPorts" icon="mdi-refresh" variant="text"></v-btn>
              </template>
            </v-select>
            <div v-if="store.boardOptions?.programmers" class="ml-2 mt-2 d-flex flex-column ga-2">
              <v-row class="ma-0" align="center" no-gutters>
                <v-checkbox class="mr-6" v-model="useProgrammer" label="Use programmer for upload" density="compact"
                  hide-details></v-checkbox>
                <v-select width="250" v-model="programmer" label="Programmer" density="compact" hide-details
                  :items="store.boardOptions.programmers" item-title="name" item-value="id" return-object></v-select>
              </v-row>
              <div>
                <v-tooltip location="top" text="Uses the selected board, board options, programmer, and port when available.">
                  <template #activator="{ props }">
                    <span v-bind="props">
                      <v-btn data-testid="burn-bootloader" prepend-icon="mdi-download" :disabled="!canBurnBootloader"
                        @click="burnBootloader">
                        Burn Bootloader
                      </v-btn>
                    </span>
                  </template>
                </v-tooltip>
              </div>
              <v-checkbox class="my-0" v-model="optimize_for_debug" density="compact" hide-details
                label="Optimize compile output for debugging, rather than for release"></v-checkbox>
              <div>
                <v-tooltip location="top" text="Creates or updates .vscode/launch.json for the selected board and programmer.">
                  <template #activator="{ props }">
                    <span v-bind="props">
                      <v-btn data-testid="generate-cortex-debug" prepend-icon="mdi-bug" :disabled="!canGenerateCortexDebugConfiguration"
                        @click="generateCortexDebugConfiguration">
                        Generate Cortex-Debug Configuration
                      </v-btn>
                    </span>
                  </template>
                </v-tooltip>
              </div>
              <div>
                <v-tooltip location="top" text="Starts the generated Cortex-Debug configuration for the selected board and programmer.">
                  <template #activator="{ props }">
                    <span v-bind="props">
                      <v-btn data-testid="start-cortex-debug" prepend-icon="mdi-play" :disabled="!canGenerateCortexDebugConfiguration"
                        @click="startGeneratedCortexDebug">
                        Start Generated Cortex-Debug
                      </v-btn>
                    </span>
                  </template>
                </v-tooltip>
              </div>
            </div>
          </v-card>

          <v-card v-if="store.projectStatus?.status == ARDUINO_ERRORS.WRONG_FOLDER_NAME" class="pa-4"
            color="red-darken-3" prepend-icon="mdi-alert-circle-outline" rounded="lg">
            <template #title>
              <h2 class="text-h6 font-weight-bold">Sketch name and folder name do not match</h2>
            </template>
            <v-card-text>
              Your sketch name is '{{ store.projectStatus?.sketchName }}' and folder name is '{{
                store.projectStatus?.folderName }}', they must have the same name.
            </v-card-text>
          </v-card>
          <div v-if="store.projectStatus == null && !store.projectInfo?.board == null">
            <v-card class="mt-5">
              <v-card-item title="Getting Project Information">
                <template v-slot:subtitle>
                  Please wait
                </template>
              </v-card-item>
              <v-card-text class="py-0">
                <v-progress-linear color="grey" indeterminate></v-progress-linear>
              </v-card-text>
            </v-card>
          </div>
          <div v-else>
            <div v-if="store.projectStatus?.status == ARDUINO_ERRORS.NO_ERRORS && !store.projectInfo?.board">
              <v-row>
                <v-col cols="12">
                  <v-alert type="info" variant="tonal">
                    <v-alert-title>Sketch Configuration</v-alert-title>
                    <div>
                      The standard Arduino Sketch configuration is also helpful to create build profiles easily for
                      beginners.
                    </div>
                    <v-btn class="mt-5" @click="router.push({ name: 'board-selection' })">Select your board</v-btn>
                  </v-alert>
                </v-col>
              </v-row>
            </div>
          </div>
          <v-card class="mt-5 pa-4"
            v-if="store.projectStatus?.status == ARDUINO_ERRORS.NO_ERRORS && (store.projectInfo?.board || isProfileActive)" color="primary"
            prepend-icon="mdi-serial-port" rounded="lg">
            <template #title>
              <h2 class="text-h6 font-weight-bold">Serial Monitor Extension Settings</h2>
            </template>
            <div class="d-flex flex-wrap align-center ga-3 mb-3">
              <div class="flex-grow-1">
                <div class="text-body-2">After manual upload</div>
                <strong v-if="store.serialMonitorAfterUpload" data-testid="monitor-after-upload">
                  {{ monitorAfterUploadLabels[store.serialMonitorAfterUpload] }}
                </strong>
              </div>
              <v-btn variant="text" prepend-icon="mdi-cog-outline" @click="openSerialMonitorSettings">
                Change in VS Code Settings
              </v-btn>
            </div>
            <p v-if="isProfileActive" class="text-body-2 mb-3">
              The active build profile uses its own connection settings from Profiles Manager.
              <span v-if="store.projectInfo?.board">The fields below apply when profiles are off.</span>
            </p>
            <SerialMonitorSettings v-if="store.projectInfo?.board" v-model:monitorPortSettings="monitorPortSettings" profile_name=""
              :serialPortsAvailable="serialPortsAvailable" @update="updatePortSettings" @refreshPorts="refreshPorts" />
          </v-card>
        </v-col>
      </v-row>
    </v-responsive>
  </v-container>
</template>
