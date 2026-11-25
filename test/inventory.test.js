import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inventoryFlags, processJsonOrder } from '../src/inventory.js';
import { JsonStore } from '../src/store.js';

const fixture = () => ({ inventoryMovements: [], products: [
  { id: 'limited', storeId: 's', active: true, available: true, visibleInStore: true, trackInventory: true, stock: 3 },
  { id: 'unlimited', storeId: 's', active: true, available: true, trackInventory: false, stock: null },
] });
const store = { id: 's' };

test('decrements tracked stock and writes a sale movement; unlimited stock is unchanged', () => {
  const data = fixture();
  assert.deepEqual(processJsonOrder(data, store, [{ productId: 'limited', quantity: 2 }, { productId: 'unlimited', quantity: 1 }], 'ref'), [
    { productId: 'limited', quantity: 2, stockAfter: 1 }, { productId: 'unlimited', quantity: 1, stockAfter: null },
  ]);
  assert.equal(data.products[0].stock, 1);
  assert.equal(data.inventoryMovements[0].quantity, -2);
});

test('insufficient stock rejects all items without partial deductions', () => {
  const data = fixture();
  assert.throws(() => processJsonOrder(data, store, [{ productId: 'limited', quantity: 2 }, { productId: 'unlimited', quantity: 1 }, { productId: 'limited', quantity: 2 }], 'ref'), error => error.status === 409);
  assert.equal(data.products[0].stock, 3);
  assert.equal(data.inventoryMovements.length, 0);
});

test('hidden products cannot be ordered', () => {
  const data = fixture(); data.products[0].visibleInStore = false;
  assert.throws(() => processJsonOrder(data, store, [{ productId: 'limited', quantity: 1 }], 'ref'), error => error.status === 404);
  assert.equal(data.products[0].stock, 3);
});

test('product edits preserve inventory flags when fields are omitted', () => {
  assert.deepEqual(inventoryFlags({}, { visibleInStore: false, trackInventory: true }), { visibleInStore: false, trackInventory: true });
  assert.deepEqual(inventoryFlags({}, {}), { visibleInStore: true, trackInventory: false });
  assert.deepEqual(inventoryFlags({ visibleInStore: 'off', trackInventory: 'off' }, { visibleInStore: true, trackInventory: true }), { visibleInStore: false, trackInventory: false });
});

test('JSON stock endpoint behavior records initial and adjustment movements and checks expected stock', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'inventory-json-'));
  const store = new JsonStore(path.join(directory, 'store.json'));
  store.data = { products: [{ id: 'p', storeId: 's', stock: null, trackInventory: false }], inventoryMovements: [] };
  const initial = await store.setProductStock('s', 'p', 5, null, 'u');
  assert.equal(initial.stock, 5); assert.equal(initial.trackInventory, true);
  assert.equal(store.data.inventoryMovements[0].type, 'initial');
  assert.equal(store.data.inventoryMovements[0].quantity, 5);
  await store.setProductStock('s', 'p', 3, 5, 'u');
  assert.equal(store.data.inventoryMovements[0].type, 'adjustment');
  assert.equal(store.data.inventoryMovements[0].quantity, -2);
  await assert.rejects(store.setProductStock('s', 'p', 4, 5, 'u'), error => error.status === 409 && error.stock === 3);
  await store.setProductStock('s', 'p', null, 3, 'u');
  assert.equal(store.data.products[0].trackInventory, false);
  assert.equal(store.data.products[0].stock, null);
  assert.equal(store.data.inventoryMovements.length, 2);
  await fs.rm(directory, { recursive: true, force: true });
});

test('JSON writes share one queue and persist the latest state safely', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'inventory-json-'));
  const filename = path.join(directory, 'store.json'); const store = new JsonStore(filename);
  store.data = { products: [], inventoryMovements: [] };
  store.data.products.push({ id: 'one' }); const first = store.save();
  store.data.products.push({ id: 'two' }); const second = store.save();
  await Promise.all([first, second]);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')).products.map(item => item.id), ['one', 'two']);
  await fs.rm(directory, { recursive: true, force: true });
});
