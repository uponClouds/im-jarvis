function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError('canonical numbers must be finite');
  }
  return Object.is(value, -0) ? '0' : JSON.stringify(value);
}

function canonicalString(value: string): string {
  return JSON.stringify(value.normalize('NFC'));
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function serialize(value: unknown, active: WeakSet<object>): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return canonicalString(value);
  }
  if (typeof value === 'number') {
    return canonicalNumber(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value !== 'object') {
    throw new TypeError(`canonical does not support ${typeof value}`);
  }
  if (active.has(value)) {
    throw new TypeError('canonical does not support circular values');
  }

  active.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => serialize(item, active)).join(',')}]`;
    }
    if (!isPlainObject(value)) {
      throw new TypeError('canonical only supports plain objects and arrays');
    }

    const entries: { normalizedKey: string; childValue: unknown }[] = [];
    for (const key of Object.keys(value)) {
      const childValue = value[key];
      if (childValue !== undefined) {
        entries.push({ normalizedKey: key.normalize('NFC'), childValue });
      }
    }
    entries.sort((left, right) => {
      if (left.normalizedKey < right.normalizedKey) {
        return -1;
      }
      if (left.normalizedKey > right.normalizedKey) {
        return 1;
      }
      return 0;
    });

    for (let index = 1; index < entries.length; index += 1) {
      if (entries[index]?.normalizedKey === entries[index - 1]?.normalizedKey) {
        throw new TypeError('canonical object keys collide after NFC normalization');
      }
    }

    return `{${entries
      .map(
        ({ normalizedKey, childValue }) =>
          `${JSON.stringify(normalizedKey)}:${serialize(childValue, active)}`,
      )
      .join(',')}}`;
  } finally {
    active.delete(value);
  }
}

export function canonical(value: unknown): string {
  return serialize(value, new WeakSet());
}
