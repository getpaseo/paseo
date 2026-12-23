import type { NewInstance } from "./instance";

/**
 * The Duplicate form for one opening of its sheet. Plain data and commands with no React, so what a
 * late creation may do is testable. See docs/forms.md.
 */

export interface InstanceFormHost {
  /** The registered providers there are to copy. */
  bases: readonly string[];
  /** A creation is under way, whichever opening started it. */
  creating: boolean;
}

export interface InstanceFormSeed extends InstanceFormHost {
  /** The provider to copy until the user picks one. The first registered one when absent. */
  initialBaseId?: string;
}

export interface InstanceFormState {
  baseId: string | null;
  name: string;
  instanceDir: boolean;
  creating: boolean;
  canCreate: boolean;
}

export type AddInstance = (instance: NewInstance) => {
  providerId: string;
  added: Promise<boolean>;
};

export interface InstanceFormModel {
  getState(): InstanceFormState;
  subscribe(listener: () => void): () => void;
  applyHost(host: InstanceFormHost): void;
  setBase(baseId: string): void;
  setName(name: string): void;
  setInstanceDir(instanceDir: boolean): void;
  /**
   * Creates the instance. Resolves with the ID to open, or null when there is none: nothing was
   * ready to create, the creation failed, or the form closed before it finished.
   */
  submit(addInstance: AddInstance): Promise<string | null>;
  close(): void;
}

interface Inputs extends InstanceFormHost {
  pickedBaseId: string | null;
  name: string;
  instanceDir: boolean;
}

export function openInstanceForm(seed: InstanceFormSeed): InstanceFormModel {
  const listeners = new Set<() => void>();
  let closed = false;
  let inputs: Inputs = {
    bases: seed.bases,
    creating: seed.creating,
    pickedBaseId: null,
    name: "",
    instanceDir: true,
  };

  function derive(): InstanceFormState {
    const { bases, creating, pickedBaseId, name, instanceDir } = inputs;
    const baseId = pickedBaseId ?? seed.initialBaseId ?? bases[0] ?? null;
    const registered = baseId !== null && bases.includes(baseId);
    const canCreate = registered && name.trim() !== "" && !creating;
    return { baseId, name, instanceDir, creating, canCreate };
  }

  let state = derive();

  function publish(next: Partial<Inputs>): void {
    inputs = { ...inputs, ...next };
    state = derive();
    for (const listener of listeners) listener();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    applyHost({ bases, creating }) {
      if (bases !== inputs.bases || creating !== inputs.creating) publish({ bases, creating });
    },
    setBase: (pickedBaseId) => publish({ pickedBaseId }),
    setName: (name) => publish({ name }),
    setInstanceDir: (instanceDir) => publish({ instanceDir }),
    async submit(addInstance) {
      const { baseId, name, instanceDir, canCreate } = state;
      if (!canCreate || baseId === null) return null;
      const { providerId, added } = addInstance({ baseId, name, instanceDir });
      return (await added) && !closed ? providerId : null;
    },
    close() {
      closed = true;
    },
  };
}
