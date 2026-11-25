import test from 'node:test';
import assert from 'node:assert/strict';
import { processJsonOrder } from '../src/inventory.js';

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
