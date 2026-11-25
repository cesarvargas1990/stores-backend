import crypto from 'node:crypto';
import { customerSaleSnapshot } from './customers.js';
import { SalesError } from './sales-error.js';

const PAYMENT_METHODS = new Set(['cash', 'card', 'transfer', 'nequi', 'daviplata']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export { SalesError } from './sales-error.js';

export function validateSaleInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SalesError(400, 'El cuerpo de venta debe ser un objeto.');
  if (typeof input.clientRequestId !== 'string' || !UUID_RE.test(input.clientRequestId)) throw new SalesError(400, 'clientRequestId debe ser un UUID.');
  const customer = input.customer || {};
  if (typeof customer !== 'object' || Array.isArray(customer)) throw new SalesError(400, 'customer debe ser un objeto.');
  const customerId = customer.customerId ?? input.customerId ?? null;
  if (customerId !== null && (typeof customerId !== 'string' || !UUID_RE.test(customerId))) throw new SalesError(400, 'customerId debe ser un UUID.');
  const name = String(customer.name ?? '').trim();
  if (!customerId && (!name || name.length > 120)) throw new SalesError(400, 'El nombre del cliente es obligatorio (1 a 120 caracteres).');
  if (!PAYMENT_METHODS.has(input.paymentMethod)) throw new SalesError(400, 'Método de pago inválido.');
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) throw new SalesError(400, 'La venta debe incluir entre 1 y 100 productos.');
  const items = input.items.map(item => {
    if (!item || typeof item.productId !== 'string' || !UUID_RE.test(item.productId) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 999 || !Number.isInteger(item.unitPrice) || item.unitPrice < 0 || item.unitPrice > 1_000_000_000) throw new SalesError(400, 'Cada producto requiere productId UUID, quantity (1 a 999) y unitPrice (0 a 1000000000), todos válidos.');
    return { productId: item.productId, quantity: item.quantity, unitPrice: item.unitPrice };
  });
  const total = items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
  if (!Number.isSafeInteger(total)) throw new SalesError(400, 'El total supera el límite permitido.');
  let amountReceived = total;
  let change = 0;
  if (input.paymentMethod === 'cash') {
    if (!Number.isInteger(input.amountReceived) || input.amountReceived < total || input.amountReceived > Number.MAX_SAFE_INTEGER) throw new SalesError(400, 'amountReceived debe ser un entero igual o mayor al total en efectivo.');
    amountReceived = input.amountReceived; change = amountReceived - total;
  }
  return {
    clientRequestId: input.clientRequestId.toLowerCase(), customerId, customer: { id: null, name, document: String(customer.document ?? '').trim().slice(0, 80), phone: String(customer.phone ?? '').trim().slice(0, 40) },
    items, total, paymentMethod: input.paymentMethod, amountReceived, change,
    paymentReference: String(input.paymentReference ?? '').trim().slice(0, 120), notes: String(input.notes ?? '').trim().slice(0, 1000),
  };
}

export function productLine(product, item) {
  const listPrice = Math.round(Number(product.price) || 0);
  return { productId: product.id, name: product.name, sku: product.sku || '', imageUrl: product.imageUrl || '', quantity: item.quantity, unitPrice: item.unitPrice, listPrice, subtotal: item.unitPrice * item.quantity };
}

export function createJsonSale(data, store, seller, rawInput, timestamp = new Date().toISOString()) {
  const input = validateSaleInput(rawInput);
  data.sales ||= []; data.saleSequences ||= {};
  const previous = data.sales.find(sale => sale.storeId === store.id && sale.clientRequestId === input.clientRequestId);
  if (previous) return { sale: previous, replay: true };
  input.customer = input.customerId ? customerSaleSnapshot(data, store.id, input.customerId) : input.customer;
  const quantities = new Map(); for (const item of input.items) quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
  const productMap = new Map(data.products.filter(product => product.storeId === store.id && quantities.has(product.id)).map(product => [product.id, product]));
  const missing = [...quantities.keys()].filter(id => { const product = productMap.get(id); return !product || !product.active || !product.available; });
  if (missing.length) throw new SalesError(404, 'Hay productos inexistentes o inactivos.', { items: missing.map(productId => ({ productId })) });
  const shortages = [...quantities].filter(([productId, quantity]) => { const product = productMap.get(productId); return product.trackInventory === true && (Number(product.stock) || 0) < quantity; }).map(([productId]) => ({ productId, available: Number(productMap.get(productId).stock) || 0 }));
  if (shortages.length) throw new SalesError(409, 'Stock insuficiente.', { items: shortages });
  const nextNumber = (Number(data.saleSequences[store.id]) || 0) + 1; data.saleSequences[store.id] = nextNumber;
  const number = `V-${String(nextNumber).padStart(6, '0')}`;
  const items = input.items.map(item => ({ ...productLine(productMap.get(item.productId), item), inventoryDeducted: productMap.get(item.productId).trackInventory === true }));
  const sale = { id: crypto.randomUUID(), storeId: store.id, clientRequestId: input.clientRequestId, number, createdAt: timestamp, seller: { id: seller.id, name: seller.name || seller.email || 'Vendedor' }, customer: input.customer, items, total: input.total, paymentMethod: input.paymentMethod, amountReceived: input.amountReceived, change: input.change, paymentReference: input.paymentReference, notes: input.notes, status: 'completed', voidedAt: null, voidedBy: null, voidReason: '' };
  for (const [productId, quantity] of quantities) {
    const product = productMap.get(productId);
    if (product.trackInventory === true) {
      product.stock -= quantity; product.updatedAt = timestamp;
      (data.inventoryMovements ||= []).unshift({ id: crypto.randomUUID(), storeId: store.id, productId, type: 'sale', quantity: -quantity, stockAfter: product.stock, note: `Venta ${number}`, reference: number, createdBy: seller.id, createdAt: timestamp });
    }
  }
  data.sales.push(sale);
  return { sale, replay: false };
}

export function voidJsonSale(data, store, saleId, actor, reason, timestamp = new Date().toISOString()) {
  const sale = (data.sales || []).find(item => item.id === saleId && item.storeId === store.id);
  if (!sale) throw new SalesError(404, 'Venta no encontrada.');
  if (sale.status === 'voided') throw new SalesError(409, 'La venta ya está anulada.');
  const quantities = new Map();
  for (const item of sale.items) if (item.inventoryDeducted) quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
  for (const [productId, quantity] of quantities) {
    const product = data.products.find(candidate => candidate.id === productId && candidate.storeId === store.id);
    if (!product || product.trackInventory !== true) continue;
    product.stock = (Number(product.stock) || 0) + quantity; product.updatedAt = timestamp;
    (data.inventoryMovements ||= []).unshift({ id: crypto.randomUUID(), storeId: store.id, productId, type: 'return', quantity, stockAfter: product.stock, note: `Anulación ${sale.number}`, reference: sale.number, createdBy: actor.id, createdAt: timestamp });
  }
  sale.status = 'voided'; sale.voidedAt = timestamp; sale.voidedBy = { id: actor.id, name: actor.name || actor.email || 'Administrador' }; sale.voidReason = reason;
  return sale;
}

export function bogotaToday(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
function validDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value; }
export function saleDateRange(from, to, today = bogotaToday()) {
  if (from && !validDate(from) || to && !validDate(to)) throw new SalesError(400, 'from y to deben usar YYYY-MM-DD.');
  const start = from || to || today; const end = to || from || today;
  if (start > end) throw new SalesError(400, 'from no puede ser posterior a to.');
  return { from: start, to: end };
}
export function bogotaDate(value) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value)); }

export function filterJsonSales(data, store, user, query) {
  const range = saleDateRange(query.from, query.to);
  const paymentMethod = query.paymentMethod || ''; const q = String(query.q || '').trim().toLocaleLowerCase('es');
  const page = Math.max(1, Math.floor(Number(query.page) || 1)); const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query.pageSize) || 25))); const status = query.status || 'all';
  if (!['all','completed','voided'].includes(status)) throw new SalesError(400, 'status debe ser all, completed o voided.');
  const sellerId = user.role === 'seller' ? user.id : String(query.sellerId || '');
  const filtered = (data.sales || []).filter(sale => {
    const day = bogotaDate(sale.createdAt);
    return sale.storeId === store.id && day >= range.from && day <= range.to && (!paymentMethod || sale.paymentMethod === paymentMethod) && (!sellerId || sale.seller.id === sellerId) && (!q || `${sale.number} ${sale.customer.name} ${sale.customer.document}`.toLocaleLowerCase('es').includes(q));
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number.localeCompare(a.number));
  const matches = filtered.filter(sale => status === 'all' || (sale.status || 'completed') === status);
  const completed = filtered.filter(sale => (sale.status || 'completed') === 'completed'); const voided = filtered.filter(sale => sale.status === 'voided');
  const selected = matches.slice((page - 1) * pageSize, page * pageSize);
  const byPayment = new Map(), byDay = new Map(), bySeller = new Map(); let units = 0;
  for (const sale of completed) {
    const payment = byPayment.get(sale.paymentMethod) || { method: sale.paymentMethod, count: 0, total: 0 }; payment.count++; payment.total += sale.total; byPayment.set(sale.paymentMethod, payment);
    const date = bogotaDate(sale.createdAt); const day = byDay.get(date) || { date, count: 0, total: 0 }; day.count++; day.total += sale.total; byDay.set(date, day);
    const seller = bySeller.get(sale.seller.id) || { sellerId: sale.seller.id, name: sale.seller.name, count: 0, total: 0 }; seller.count++; seller.total += sale.total; bySeller.set(sale.seller.id, seller);
    units += sale.items.reduce((sum, item) => sum + item.quantity, 0);
  }
  const sellers = user.role === 'seller' ? [{ id: user.id, name: user.name || user.email }] : data.users.filter(candidate => candidate.role === 'seller' && candidate.active !== false && candidate.storeIds?.includes(store.id)).map(candidate => ({ id: candidate.id, name: candidate.name || candidate.email })).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  return { sales: selected.map(({ storeId, clientRequestId, ...sale }) => ({ ...sale, customer: { id: sale.customer?.id ?? null, name: sale.customer?.name || '', document: sale.customer?.document || '', phone: sale.customer?.phone || '' }, status: sale.status || 'completed', items: sale.items.map(({ inventoryDeducted, ...item }) => item) })), total: matches.length, page, pageSize, summary: { count: completed.length, totalAmount: completed.reduce((sum, sale) => sum + sale.total, 0), units, byPaymentMethod: [...byPayment.values()], byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)), bySeller: [...bySeller.values()].sort((a, b) => a.name.localeCompare(b.name, 'es')), voidedCount: voided.length, voidedAmount: voided.reduce((sum, sale) => sum + sale.total, 0) }, sellers };
}
