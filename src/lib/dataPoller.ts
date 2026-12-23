import { colimaApi, sysMethods, gapSubscribe, type ColimaInstance, type SystemInfo } from "./api";
import { loadCapabilities } from "../store/capabilities.svelte";
import { normalizeContainer, normalizeImage } from "./normalizers";
import {
  containerResources, imageResources, volumeResources, networkResources,
  ensureDockerRuntime, resumeDockerResources, suspendDockerResources,
} from "./dockerResources";
import { dockerState, resourceState, dashboardState, isEventCooldownActive, uiState, isValidPage } from "../store.svelte";
import { getAppSetting } from "./settingsStore.svelte";
import { setVisibleInterval } from "./visibleInterval";
import { globalToast } from "./globalToast";
import { t } from "./i18n.svelte";

import { isRunningInTauri } from "./env";
let _refetchRetryCount = 0;
const MAX_REFETCH_RETRIES = 10;
let stopPolling: (() => void) | null = null;
let refetchRetryTimeout: ReturnType<typeof setTimeout> | null = null;
let disposed = false;
let awaitingReconnect = false;
let connectionGeneration = 0;
let dockerRefetch: Promise<void> | null = null;
let retryOnVisible: (() => void) | null = null;
let stopSysPoll: (() => void) | null = null;
let activeUnlisteners: (() => void)[] = [];

function trackUnlisten(promise: Promise<() => void>) {
  promise
    .then((unlisten) => {
      if (disposed) {
        unlisten();
        return;
      }
      activeUnlisteners.push(unlisten);
    })
    .catch(() => {});
}

/**
 * Keep a previously detected system probe if a later refresh returns an
 * all-false timeout payload (all three core binaries missing simultaneously).
 */
export function mergeSystemInfo(prev: SystemInfo | null, next: SystemInfo): SystemInfo {
  if (
    prev?.colima_installed &&
    !next.colima_installed &&
    !next.docker_installed &&
    !next.lima_installed
  ) {
    return prev;
  }
  return next;
}

export async function refreshManual() {
  try {
    const [instanceList, sysInfo] = await Promise.all([
      colimaApi.listInstances().catch(() => [] as ColimaInstance[]),
      sysMethods.checkSystem().catch(() => null),
    ]);
    dashboardState.colimaInstances = instanceList;
    dashboardState.instancesLoaded = true;
    if (sysInfo) dashboardState.systemInfo = mergeSystemInfo(dashboardState.systemInfo, sysInfo);
  } catch (e) {
    uiState.globalError = String(e);
  } finally {
    // loading handled by consumer or not needed globally anymore
  }
}

function clearRefetchRetry() {
  if (refetchRetryTimeout) clearTimeout(refetchRetryTimeout);
  refetchRetryTimeout = null;
  if (retryOnVisible) document.removeEventListener("visibilitychange", retryOnVisible);
  retryOnVisible = null;
}

function scheduleRefetchRetry(generation = connectionGeneration) {
  if (
    disposed || awaitingReconnect || generation !== connectionGeneration ||
    refetchRetryTimeout || retryOnVisible
  ) return;

  const delay = ++_refetchRetryCount < MAX_REFETCH_RETRIES ? 5000 : 15000;
  refetchRetryTimeout = setTimeout(() => {
    refetchRetryTimeout = null;
    if (disposed || awaitingReconnect || generation !== connectionGeneration) return;
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      void refetchAllResources();
      return;
    }
    retryOnVisible = () => {
      if (document.visibilityState !== "visible") return;
      clearRefetchRetry();
      if (disposed || awaitingReconnect || generation !== connectionGeneration) return;
      void refetchAllResources();
    };
    document.addEventListener("visibilitychange", retryOnVisible);
  }, delay);
}

function refetchResources(ensureSnapshots = false): Promise<void> {
  if (disposed || awaitingReconnect) return Promise.resolve();
  if (dockerRefetch) return dockerRefetch;
  clearRefetchRetry();

  const result = Promise.all([
    ensureSnapshots ? containerResources.ensure() : containerResources.refresh(),
    ensureSnapshots ? imageResources.ensure() : imageResources.refresh(),
    volumeResources.refresh(),
    networkResources.refresh(),
  ]).then((results) => {
    if (dockerRefetch !== result) return;
    dockerRefetch = null;
    if (results.every(Boolean)) {
      _refetchRetryCount = 0;
    } else {
      if (!results[0]) void refreshManual();
      scheduleRefetchRetry();
    }
  });
  dockerRefetch = result;
  return result;
}

export function refetchAllResources() {
  return refetchResources();
}

interface DockerStateUpdate {
  containers?: Record<string, unknown>[];
  images?: Record<string, unknown>[];
  changed?: ("containers" | "images" | "volumes" | "networks")[];
}

function handleDockerStateUpdated(data: DockerStateUpdate) {
  if (disposed || awaitingReconnect) return;

  if (!isEventCooldownActive() && Array.isArray(data.containers)
      && (!data.changed || data.changed.includes("containers"))) {
    containerResources.accept(data.containers.map(normalizeContainer));
  }
  if (Array.isArray(data.images) && (!data.changed || data.changed.includes("images"))) {
    imageResources.accept(data.images.map(normalizeImage));
  }
  const generation = connectionGeneration;
  const refreshes: Promise<boolean>[] = [];
  if (!data.changed || data.changed.includes("volumes")) refreshes.push(volumeResources.afterChange());
  if (!data.changed || data.changed.includes("networks")) refreshes.push(networkResources.afterChange());
  if (refreshes.length) {
    void Promise.all(refreshes).then((results) => {
      if (
        !results.every(Boolean) && !disposed && !awaitingReconnect &&
        generation === connectionGeneration
      ) {
        scheduleRefetchRetry(generation);
      }
    });
  }
}

function handleConnectionLost() {
  connectionGeneration++;
  awaitingReconnect = true;
  dockerRefetch = null;
  clearRefetchRetry();
  suspendDockerResources();
  dockerState.containers = [];
  dockerState.images = [];
  resourceState.volumes = [];
  resourceState.networks = [];
  dockerState.loading = true;
  resourceState.volumesLoading = true;
  resourceState.networksLoading = true;
}

function handleDockerReconnected(snapshot?: DockerStateUpdate) {
  connectionGeneration++;
  awaitingReconnect = false;
  resumeDockerResources();
  if (snapshot) handleDockerStateUpdated(snapshot);
  ensureDockerRuntime(true);
  return refetchResources(true);
}

function showUnsupportedRuntimeToast(payload: { runtime?: string; profiles?: string[] }) {
  const runtime = payload.runtime || "containerd";
  const profiles = payload.profiles?.join(", ") || "unknown";
  globalToast(
    "error",
    t("docker.unsupported_runtime", {
      default: "{runtime} runtime is not supported",
      runtime,
      profiles,
    }),
    {
      hint: t("docker.unsupported_runtime_hint", {
        default: "ColimaUI requires the Docker runtime. Stop the profile and run: colima start --runtime docker",
      }),
    }
  );
}

export function startDataPoller() {
  // A second start after a teardown (HMR, or a re-mounted root) must not
  // inherit the previous run's disposed flag or its retry count.
  disposed = false;
  connectionGeneration++;
  awaitingReconnect = false;
  resumeDockerResources();
  _refetchRetryCount = 0;
  refreshManual();
  refetchAllResources();
  // Load once at startup so pages can explain an empty list ("Colima isn't
  // installed") instead of just showing nothing. The backend caches this and
  // drops the cache when an instance changes state, so refreshing is cheap.
  loadCapabilities();

  const rsEnabled = getAppSetting("colimaui_auto_pause") === "true";
  const rsMins = parseInt(getAppSetting("colimaui_auto_pause_mins") || "15", 10);
  sysMethods.setResourceSaver(rsEnabled, rsMins).catch(() => {});

  stopSysPoll = setVisibleInterval(() => {
    sysMethods
      .checkSystem()
      .then((s) => {
        if (s) dashboardState.systemInfo = mergeSystemInfo(dashboardState.systemInfo, s);
      })
      .catch(() => {});
  }, 30000);

  const staleUnlisteners = activeUnlisteners;
  activeUnlisteners = [];
  for (const fn of staleUnlisteners) {
    fn();
  }

  if (isRunningInTauri()) {
    import("@tauri-apps/api/event").then((mod) => {
      if (disposed) return;
      trackUnlisten(
        mod.listen("instances-update", (event: { payload: { instances?: ColimaInstance[] } }) => {
          if (event.payload.instances) dashboardState.colimaInstances = event.payload.instances;
          dashboardState.instancesLoaded = true;
          // Starting or stopping an instance flips Colima and Docker between
          // "installed but not running" and "usable".
          loadCapabilities();
        })
      );
      trackUnlisten(
        mod.listen("docker-state-updated", (event: { payload: DockerStateUpdate }) =>
          handleDockerStateUpdated(event.payload)
        )
      );
      trackUnlisten(mod.listen("docker-connection-lost", handleConnectionLost));
      trackUnlisten(mod.listen("docker-reconnected", () => handleDockerReconnected()));
      trackUnlisten(
        mod.listen("docker-unsupported-runtime", (event: { payload: { runtime?: string; profiles?: string[] } }) =>
          showUnsupportedRuntimeToast(event.payload)
        )
      );
      // Tray menu navigation (container click / Help) drives the active page.
      trackUnlisten(
        mod.listen("navigate", (event: { payload?: { page?: unknown } }) => {
          const page = event.payload?.page;
          if (typeof page === "string" && isValidPage(page)) {
            uiState.currentPage = page;
          }
        })
      );
    }).catch(() => {});
  } else {
    let instancesOffline = false;
    let dockerOffline = false;
    let dockerOpened = false;
    let awaitingBrowserSnapshot = false;
    const updateFallbackPolling = () => {
      if (disposed) return;
      if (instancesOffline || dockerOffline) {
        if (!stopPolling) {
          stopPolling = setVisibleInterval(() => {
            if (instancesOffline) void refreshManual();
            if (dockerOffline) void refetchAllResources();
          }, 5000);
        }
      } else if (stopPolling) {
        stopPolling();
        stopPolling = null;
      }
    };
    const recoverDockerInventory = () => {
      if (awaitingReconnect) {
        // A transport reconnect alone does not establish daemon liveness.
        awaitingBrowserSnapshot = true;
        return;
      }
      // Reads already on the wire may predate missed events.
      for (const resource of [containerResources, imageResources, volumeResources, networkResources]) {
        void resource.afterChange();
      }
      void refetchAllResources();
    };

    const unsubInstances = gapSubscribe<{ topic?: string; data?: unknown }>({
      query: `subscription InstanceEventsStream($topics: [String!]) {
  instanceEvents(topics: $topics) {
    topic
    data
  }
}`,
      operationName: "InstanceEventsStream",
      variables: { topics: ["instances-update"] },
      field: "instanceEvents",
      onOpen: () => {
        instancesOffline = false;
        updateFallbackPolling();
      },
      onError: () => {
        instancesOffline = true;
        updateFallbackPolling();
      },
      onEvent: (ev) => {
        if (ev?.topic === "instances-update" && ev.data && typeof ev.data === "object") {
          const payload = ev.data as { instances?: ColimaInstance[] };
          if (payload.instances) dashboardState.colimaInstances = payload.instances;
          dashboardState.instancesLoaded = true;
          loadCapabilities();
        }
      },
    });

    const unsubDocker = gapSubscribe<{ topic?: string; data?: unknown }>({
      query: `subscription DockerEventsStream($topics: [String!]) {
  dockerEvents(topics: $topics) {
    topic
    data
  }
}`,
      operationName: "DockerEventsStream",
      variables: {
        topics: [
          "docker-state-updated",
          "docker-connection-lost",
          "docker-reconnected",
          "docker-unsupported-runtime",
        ],
      },
      field: "dockerEvents",
      onOpen: () => {
        if (disposed) return;
        if (dockerOffline || dockerOpened) recoverDockerInventory();
        dockerOpened = true;
        dockerOffline = false;
        updateFallbackPolling();
      },
      onError: () => {
        dockerOffline = true;
        updateFallbackPolling();
      },
      onEvent: (ev) => {
        if (disposed || !ev?.topic) return;
        if (ev.topic === "stream-lagged") {
          recoverDockerInventory();
        } else if (ev.topic === "docker-state-updated" && ev.data && typeof ev.data === "object") {
          const snapshot = ev.data as DockerStateUpdate;
          if (awaitingReconnect && awaitingBrowserSnapshot && Array.isArray(snapshot.containers)) {
            awaitingBrowserSnapshot = false;
            void handleDockerReconnected(snapshot);
          } else {
            handleDockerStateUpdated(snapshot);
          }
        } else if (ev.topic === "docker-connection-lost") {
          awaitingBrowserSnapshot = false;
          handleConnectionLost();
        } else if (ev.topic === "docker-reconnected") {
          awaitingBrowserSnapshot = false;
          void handleDockerReconnected();
        } else if (
          ev.topic === "docker-unsupported-runtime" &&
          ev.data &&
          typeof ev.data === "object"
        ) {
          showUnsupportedRuntimeToast(ev.data as { runtime?: string; profiles?: string[] });
        }
      },
    });

    activeUnlisteners.push(unsubInstances, unsubDocker);
  }

  return stopDataPoller;
}

export function stopDataPoller() {
  disposed = true;
  connectionGeneration++;
  if (stopSysPoll) { stopSysPoll(); stopSysPoll = null; }
  if (stopPolling) { stopPolling(); stopPolling = null; }
  dockerRefetch = null;
  suspendDockerResources();
  clearRefetchRetry();
  const registered = activeUnlisteners;
  activeUnlisteners = [];
  for (const fn of registered) {
    fn();
  }
}
