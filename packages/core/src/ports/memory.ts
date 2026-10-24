// In-memory implementations of the ports for unit tests.
import type { ResourceInspector, ScheduleRegistry, ScheduleSpec, SecretStore } from "./index.ts";

export class MemoryScheduleRegistry implements ScheduleRegistry {
  readonly schedules = new Map<string, ScheduleSpec>();
  // Names whose next create / update / delete fails, to test partial failures.
  readonly failing = new Set<string>();

  async list() {
    return [...this.schedules.values()].map((s) => structuredClone(s));
  }

  async create(spec: ScheduleSpec) {
    this.check(spec.name);
    if (this.schedules.has(spec.name)) throw new Error(`schedule ${spec.name} already exists`);
    this.schedules.set(spec.name, structuredClone(spec));
  }

  async update(spec: ScheduleSpec) {
    this.check(spec.name);
    if (!this.schedules.has(spec.name)) throw new Error(`schedule ${spec.name} does not exist`);
    this.schedules.set(spec.name, structuredClone(spec));
  }

  async delete(name: string) {
    this.check(name);
    this.schedules.delete(name);
  }

  private check(name: string) {
    if (this.failing.has(name)) throw new Error(`injected failure for ${name}`);
  }
}

export class MemoryResourceInspector implements ResourceInspector {
  readonly resources = new Map<string, Record<string, string>>();

  add(arn: string, tags: Record<string, string> = {}) {
    this.resources.set(arn, tags);
    return this;
  }

  async getTags(arn: string) {
    return this.resources.get(arn) ?? null;
  }
}

export class MemorySecretStore implements SecretStore {
  readonly names = new Set<string>();

  add(name: string) {
    this.names.add(name);
    return this;
  }

  async exists(name: string) {
    return this.names.has(name);
  }
}
