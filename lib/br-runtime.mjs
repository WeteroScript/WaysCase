// Shared accessors for the parts of the server that need the Black Russia
// stack (supervisor, MassReg controller, owner panel, owner id).
let runtime = { supervisor: null, massreg: null, panel: null, ownerId: '' };

export function installBrRuntime(parts) {
  runtime = { ...runtime, ...parts };
}

export function brRuntime() {
  return runtime;
}
