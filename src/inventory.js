import { randomUUID } from 'node:crypto';

export function inventoryFlags(input, current = {}) {
  return {
    visibleInStore: input.visibleInStore === undefined ? current.visibleInStore !== false : ['on', true].includes(input.visibleInStore),
    trackInventory: input.trackInventory === undefined ? current.trackInventory === true : ['on', true].includes(input.trackInventory),
  };
}

export function processJsonOrder(data, store, items, reference, customer = {}) {
  const totals = new Map();
  for (const item of items) totals.set(item.productId, (totals.get(item.productId) || 0) + item.quantity);
  items = [...totals].map(([productId, quantity]) => ({ productId, quantity }));
  const found = items.map(item => ({ item, product: data.products.find(product => product.id === item.productId && product.storeId === store.id) }));
  const unavailable = found.filter(({ product }) => !product || !product.active || !product.available || product.visibleInStore === false).map(({ item }) => ({ productId: item.productId, available: 0 }));
  if (unavailable.length) { const error = new Error('Producto no disponible.'); error.status = 404; error.items = unavailable; throw error; }
  const insufficient = found.filter(({ item, product }) => product.trackInventory === true && (Number(product.stock) || 0) < item.quantity).map(({ item, product }) => ({ productId: item.productId, available: Number(product.stock) || 0 }));
  if (insufficient.length) { const error = new Error('Stock insuficiente.'); error.status = 409; error.items = insufficient; throw error; }
  return found.map(({ item, product }) => {
    if (product.trackInventory === true) {
      product.stock -= item.quantity;
      (data.inventoryMovements ||= []).push({ id: randomUUID(), storeId: store.id, productId: product.id, type: 'sale', quantity: -item.quantity, stockAfter: product.stock, note: customer.name ? `Pedido de ${String(customer.name).slice(0, 120)}` : 'Pedido público', reference, createdBy: null, createdAt: new Date().toISOString() });
    }
    return { productId: product.id, quantity: item.quantity, stockAfter: product.stock ?? null };
  });
}
