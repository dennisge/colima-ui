import { dockerApi, networksApi, sysMethods, volumesApi } from "./api";
import { dockerState, resourceState } from "../store.svelte";
import { normalizeError, errorMessage } from "./errors";

let suspended = false;
let runtimeRequest: Promise<void> | undefined;
let runtimeGeneration = 0;
let runtimeRefreshPending = false;

export function ensureDockerRuntime(refresh = false) {
  if (suspended) return;
  if (refresh && runtimeRequest && runtimeRefreshPending) return runtimeRequest;
  if (refresh) {
    runtimeGeneration++;
    runtimeRequest = undefined;
  }
  if (runtimeRequest) return runtimeRequest;

  const generation = runtimeGeneration;
  const request = sysMethods.getRuntimeInfo().then((name) => {
    if (!suspended && runtimeGeneration === generation && runtimeRequest === request) {
      dockerState.runtimeName = name;
      runtimeRefreshPending = false;
    }
  }, () => {
    if (runtimeGeneration === generation && runtimeRequest === request) {
      runtimeRefreshPending = false;
      runtimeRequest = undefined;
    }
  });
  runtimeRequest = request;
  runtimeRefreshPending = refresh;
  return request;
}

function dockerResource<T>(
  load: () => Promise<T[]>,
  apply: (items: T[]) => void,
  reportError?: (error: unknown) => void,
) {
  let ready = false;
  let dirty = false;
  let revision = 0;
  let generation = 0;
  let pending: Promise<boolean> | undefined;

  function refresh(): Promise<boolean> {
    if (suspended) return Promise.resolve(false);
    if (pending) return pending;

    const startedGeneration = generation;
    async function readLatest(): Promise<boolean> {
      do {
        dirty = false;
        const startedAt = revision;
        try {
          const items = await load();
          if (generation !== startedGeneration) return false;
          if (revision === startedAt) {
            apply(items);
            ready = true;
          }
        } catch (error) {
          if (generation !== startedGeneration) return false;
          if (revision === startedAt) {
            reportError?.(error);
            return false;
          }
        }
        // Coalesce changes received during this read into one trailing read.
      } while (dirty);
      return ready;
    }

    const result = readLatest().then((success) => {
      if (pending === result) {
        pending = undefined;
        if (dirty) return refresh();
      }
      return success;
    });
    pending = result;
    return result;
  }

  return {
    ensure: () => pending ?? (ready ? Promise.resolve(true) : refresh()),
    refresh,
    afterChange: () => {
      revision++;
      dirty = true;
      return refresh();
    },
    accept(items: T[]) {
      revision++;
      dirty = false;
      apply(items);
      ready = true;
    },
    reset() {
      generation++;
      revision++;
      dirty = false;
      ready = false;
      pending = undefined;
    },
  };
}

export const containerResources = dockerResource(
  () => dockerApi.listContainers(true),
  (items) => { dockerState.containers = items; dockerState.containersError = null; dockerState.loading = false; },
  (error) => { dockerState.containersError = errorMessage(normalizeError(error)); },
);

export const imageResources = dockerResource(
  () => dockerApi.listImages(),
  (items) => { dockerState.images = items; dockerState.imagesError = null; },
  (error) => { dockerState.imagesError = errorMessage(normalizeError(error)); },
);

export const volumeResources = dockerResource(
  () => volumesApi.listVolumes(),
  (items) => { resourceState.volumes = items; resourceState.volumesLoading = false; },
);

export const networkResources = dockerResource(
  () => networksApi.listNetworks(),
  (items) => { resourceState.networks = items; resourceState.networksLoading = false; },
);

export function suspendDockerResources() {
  suspended = true;
  runtimeGeneration++;
  runtimeRefreshPending = false;
  runtimeRequest = undefined;
  containerResources.reset();
  imageResources.reset();
  volumeResources.reset();
  networkResources.reset();
}

export function resumeDockerResources() {
  suspended = false;
}
