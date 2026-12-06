// Runs against the same document and resolver as the generic browser actions.
// A candidate's acceptance fields are reserved for its verified invocation.
export function blockedTeachingWrite(state, actions, protectedFields) {
  const editing = action => action.type === "fill" ||
    (action.type === "press" && /^(?:[a-z0-9]|Backspace|Delete|Enter)$/iu.test(action.key));
  const first = actions.findIndex(editing);
  if (first < 0) return -1;
  let fields;
  try {
    fields = protectedFields.flatMap(selector => [...document.querySelectorAll(selector)]);
  } catch {
    return first;
  }
  if (!fields.length) return -1;
  const { getControlById, resolveElement } = globalThis.WebGPTRunnerModules.resolver;
  return actions.findIndex(action => {
    if (!editing(action)) return false;
    try {
      const control = getControlById(state, action.targetId);
      const target = control ? resolveElement(control, action.type)?.el :
        action.type === "press" && !action.targetId ? document.activeElement : null;
      return !target || fields.some(field => field.contains(target) || target.contains(field));
    } catch {
      // The generic resolver may otherwise retarget a stale fill.
      return true;
    }
  });
}
