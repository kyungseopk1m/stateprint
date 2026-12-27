// Test runners can load the reader in a different VM with its own prototypes.
function plainPrototype(prototype: object | null) {
  if (prototype === null || prototype === Object.prototype) return true;
  if (Object.getPrototypeOf(prototype) !== null) return false;
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return typeof constructor === 'function' &&
    Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object);
}

// Compare by value without keeping a reference to the caller's mutable data.
// JSON.stringify on the input would drop undefined, invoke toJSON and depend on key order.
export function jsonKey(value: unknown, source: string): string {
  const parents = new Set<object>();

  function invalid(): never {
    throw new TypeError(`${source} must be a JSON value.`);
  }

  function member(object: object, key: string) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) invalid();
    return encode(descriptor.value);
  }

  function encode(input: unknown): string {
    if (
      input === null ||
      typeof input === 'boolean' ||
      typeof input === 'string' ||
      (typeof input === 'number' && Number.isFinite(input))
    ) {
      return JSON.stringify(input);
    }
    if (typeof input !== 'object' || parents.has(input)) invalid();
    parents.add(input);
    const prototype = Object.getPrototypeOf(input);
    const keys = Reflect.ownKeys(input);
    let result: string;
    if (Array.isArray(input)) {
      // An ordinary, dense array has one own key per index, plus length.
      if (!Array.isArray(prototype) || keys.length !== input.length + 1) invalid();
      const items = [];
      for (let i = 0; i < input.length; i++) items.push(member(input, String(i)));
      result = '[' + items.join(',') + ']';
    } else {
      if (!plainPrototype(prototype)) invalid();
      const names = keys.map(key => typeof key === 'string' ? key : invalid());
      const entries = names.sort().map(key => JSON.stringify(key) + ':' + member(input, key));
      result = '{' + entries.join(',') + '}';
    }
    parents.delete(input);
    return result;
  }

  return encode(value);
}
