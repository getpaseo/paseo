/** The measured width of one tab chip label. It is stale once `label` no longer matches the tab. */
export interface TabLabelMeasurement {
  readonly label: string;
  readonly width: number;
}

/**
 * Tab chip label widths shared by the tab rows of one workspace, so a row that mounts again lays
 * out on its first frame. Tab keys repeat across workspaces.
 */
export interface TabMeasurements {
  /** A copy of every width recorded so far, by tab key. */
  read(): Map<string, TabLabelMeasurement>;
  record(tabKey: string, measurement: TabLabelMeasurement): void;
}

export interface TabMeasurementsOwner extends TabMeasurements {
  /** Forgets every width. Later records do nothing. */
  dispose(): void;
}

export function createTabMeasurements(): TabMeasurementsOwner {
  const measurements = new Map<string, TabLabelMeasurement>();
  let isDisposed = false;
  return {
    read: () => new Map(measurements),
    record(tabKey, measurement) {
      if (!isDisposed) {
        measurements.set(tabKey, measurement);
      }
    },
    dispose() {
      isDisposed = true;
      measurements.clear();
    },
  };
}
