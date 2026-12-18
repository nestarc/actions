import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import type { Actor, Approver, JsonObject, JsonValue } from './contracts';
import { ActionError } from './errors';

const MAX_DEPTH = 32;
const MAX_NODES = 8192;
const MAX_BYTES = 64 * 1024;

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || isProxy(value) || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Never read a getter, including one on an array index or a host-supplied identity.
function ownValue(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor?.enumerable && 'value' in descriptor ? descriptor.value : undefined;
}

export function identifier(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 256 ||
    value.trim() !== value ||
    /[\p{Cc}\p{Cs}]/u.test(value)
  ) {
    throw new ActionError('INVALID_IDENTITY');
  }
  return value;
}

export function parseActor(value: unknown): Actor {
  if (!plainObject(value) || Reflect.ownKeys(value).length !== 4)
    throw new ActionError('INVALID_IDENTITY');
  return {
    tenantId: identifier(ownValue(value, 'tenantId')),
    principalId: identifier(ownValue(value, 'principalId')),
    agentId: identifier(ownValue(value, 'agentId')),
    grantId: identifier(ownValue(value, 'grantId')),
  };
}

export function parseApprover(value: unknown): Approver {
  if (!plainObject(value) || Reflect.ownKeys(value).length !== 2)
    throw new ActionError('INVALID_IDENTITY');
  return {
    tenantId: identifier(ownValue(value, 'tenantId')),
    approverId: identifier(ownValue(value, 'approverId')),
  };
}

const reserved = new Set([
  'tenantid',
  'principalid',
  'agentid',
  'grantid',
  'actionid',
  'actor',
  'actorid',
  'isapproved',
  'requiresapproval',
  'skipapproval',
  'bypassapproval',
]);

function reservedField(key: string): boolean {
  const normalized = key.replace(/[-_]/g, '').toLowerCase();
  return reserved.has(normalized) || normalized.startsWith('approv');
}

function invalidInput(): never {
  throw new ActionError('INVALID_INPUT');
}

// One representation for snapshots and fingerprints. Limit the expanded tree, including
// repeated references. The depth limit also stops cycles before exhausting the stack.
function canonicalObject(value: unknown, restrictInput: boolean): string {
  if (!plainObject(value)) invalidInput();
  let nodes = 0;
  let remaining = MAX_BYTES;

  function literal(item: JsonValue): string {
    // PostgreSQL jsonb cannot represent NUL or unpaired UTF-16 surrogates.
    if (typeof item === 'string' && (item.length > remaining || /[\0\p{Cs}]/u.test(item)))
      invalidInput();
    const encoded = JSON.stringify(item);
    remaining -= Buffer.byteLength(encoded);
    if (remaining < 0) invalidInput();
    return encoded;
  }

  function encode(item: unknown, depth: number): string {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) invalidInput();
    if (item === null || typeof item === 'boolean' || typeof item === 'string')
      return literal(item);
    if (typeof item === 'number' && Number.isFinite(item)) return literal(item);
    if (typeof item !== 'object' || isProxy(item)) invalidInput();
    if (Array.isArray(item)) {
      if (
        Object.getPrototypeOf(item) !== Array.prototype ||
        item.length > MAX_NODES - nodes ||
        Reflect.ownKeys(item).length !== item.length + 1
      )
        invalidInput();
      const values: string[] = [];
      for (let i = 0; i < item.length; i++)
        values.push(encode(ownValue(item, String(i)), depth + 1));
      return '[' + values.join(',') + ']';
    }
    if (!plainObject(item)) invalidInput();
    const keys = Reflect.ownKeys(item);
    if (keys.length > MAX_NODES - nodes) invalidInput();
    const fields = keys.map((key) => {
      if (
        typeof key !== 'string' ||
        key.length > remaining ||
        key === '__proto__' ||
        key === 'prototype' ||
        key === 'constructor' ||
        (restrictInput && reservedField(key))
      )
        invalidInput();
      return key;
    });
    return (
      '{' +
      fields
        .sort()
        .map((key) => literal(key) + ':' + encode(ownValue(item, key), depth + 1))
        .join(',') +
      '}'
    );
  }

  const json = encode(value, 0);
  if (Buffer.byteLength(json) > MAX_BYTES) invalidInput();
  return json;
}

export function parseInput(value: unknown): JsonObject {
  return JSON.parse(canonicalObject(value, true));
}

export function jsonObject(value: unknown): JsonObject {
  return JSON.parse(canonicalObject(value, false));
}

export function fingerprint(value: JsonObject): string {
  return createHash('sha256').update(canonicalObject(value, false)).digest('hex');
}
