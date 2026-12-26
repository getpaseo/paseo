import type { NewInstance } from "./instance";

/**
 * The Duplicate form for one visit to it. Plain data and commands with no React. See
 * docs/forms.md.
 */

export interface InstanceFormHost {
  /** The registered providers there are to copy. */
  bases: readonly string[];
  /** A creation is under way, whichever step or opening started it. */
  creating: boolean;
}

export interface InstanceFormSeed extends InstanceFormHost {
  /** The provider to copy until the user picks one. The first registered one when absent. */
  initialBaseId?: string;
}

export interface InstanceFormState {
  baseId: string | null;
  name: string;
  creating: boolean;
  canCreate: boolean;
}

/** Adds the instance, and resolves with its ID, or null when nothing was added. */
export type AddInstance = (instance: NewInstance) => Promise<string | null>;

export interface InstanceFormModel {
  getState(): InstanceFormState;
  subscribe(listener: () => void): () => void;
  applyHost(host: InstanceFormHost): void;
  setBase(baseId: string): void;
  setName(name: string): void;
  /** Creates the instance. Resolves with its ID, or null when nothing was added. */
  submit(addInstance: AddInstance): Promise<string | null>;
}

interface Inputs extends InstanceFormHost {
  pickedBaseId: string | null;
  name: string;
}

export function openInstanceForm(seed: InstanceFormSeed): InstanceFormModel {
  const listeners = new Set<() => void>();
  let inputs: Inputs = {
    bases: seed.bases,
    creating: seed.creating,
    pickedBaseId: null,
    name: "",
  };

  function derive(): InstanceFormState {
    const { bases, creating, pickedBaseId, name } = inputs;
    const baseId = pickedBaseId ?? seed.initialBaseId ?? bases[0] ?? null;
    const registered = baseId !== null && bases.includes(baseId);
    const canCreate = registered && name.trim() !== "" && !creating;
    return { baseId, name, creating, canCreate };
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
    async submit(addInstance) {
      const { baseId, name, canCreate } = state;
      if (!canCreate || baseId === null) return null;
      return addInstance({ baseId, name });
    },
  };
}
