/**
 * Native tool definition & registry replacing @deepseek-ai/dsh-tools.
 */

export function defineTool(definition) {
  if (!definition || typeof definition.name !== "string" || typeof definition.execute !== "function") {
    throw new Error("defineTool requires a name and execute function");
  }
  return definition;
}

export class ToolRegistry {
  constructor() {
    this._tools = new Map();
    this._onChange = new Set();
  }

  register(tool) {
    this._tools.set(tool.name, tool);
    this._emitChange();
    return () => {
      if (this._tools.get(tool.name) === tool) {
        this._tools.delete(tool.name);
        this._emitChange();
      }
    };
  }

  get(name) {
    return this._tools.get(name);
  }

  list() {
    return [...this._tools.values()];
  }

  names() {
    return [...this._tools.keys()];
  }

  onChange(listener) {
    this._onChange.add(listener);
    return () => this._onChange.delete(listener);
  }

  _emitChange() {
    for (const listener of this._onChange) {
      try { listener(); } catch {}
    }
  }
}
