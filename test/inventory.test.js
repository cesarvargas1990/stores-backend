import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inventoryFlags, processJsonOrder } from '../src/inventory.js';
import { createJsonSale, filterJsonSales, validateSaleInput, voidJsonSale } from '../src/sales.js';
import { JsonStore } from '../src/store.js';
import { createJsonCustomer, listJsonCustomers, patchJsonCustomer } from '../src/customers.js';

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

const saleProduct = (id, trackInventory, stock) => ({ id, storeId: 's', name: `Product ${id}`, sku: id, imageUrl: '', price: 20, active: true, available: true, visibleInStore: false, trackInventory, stock });
const validSale = (clientRequestId, productId = '40000000-0000-4000-8000-000000000001') => ({ clientRequestId, customer: { name: 'Cliente', document: 'CC-1' }, items: [{ productId, quantity: 1, unitPrice: 15 }], paymentMethod: 'cash', amountReceived: 20 });

test('JSON POS records snapshots, decrements stock once, and is idempotent', () => {
  const data = { products: [saleProduct('40000000-0000-4000-8000-000000000001', true, 1)], categories: [], users: [], inventoryMovements: [] };
  const store = { id: 's' }, seller = { id: 'seller-1', name: 'Vendedora' }, input = validSale('50000000-0000-4000-8000-000000000001');
  const first = createJsonSale(data, store, seller, input, '2026-02-01T04:30:00.000Z');
  const replay = createJsonSale(data, store, seller, input, '2026-02-01T04:31:00.000Z');
  assert.equal(first.sale.number, 'V-000001'); assert.equal(first.sale.total, 15); assert.equal(first.sale.items[0].listPrice, 20);
  assert.equal(first.sale.status, 'completed'); assert.equal(replay.replay, true); assert.equal(replay.sale.id, first.sale.id);
  assert.equal(data.products[0].stock, 0); assert.equal(data.saleSequences.s, 1);
  assert.equal(data.inventoryMovements[0].reference, 'V-000001'); assert.equal(data.inventoryMovements[0].createdBy, seller.id);
});

test('JSON POS stock shortage fails before saving or incrementing the receipt counter', () => {
  const data = { products: [saleProduct('40000000-0000-4000-8000-000000000001', true, 0)], categories: [], users: [] };
  assert.throws(() => createJsonSale(data, { id: 's' }, { id: 'seller' }, validSale('50000000-0000-4000-8000-000000000002')), error => error.status === 409 && error.items[0].available === 0);
  assert.deepEqual(data.sales, []); assert.deepEqual(data.saleSequences, {});
});

test('voided sale returns only stock deducted at sale and cannot be voided twice', () => {
  const tracked = saleProduct('40000000-0000-4000-8000-000000000001', true, 1); const untracked = saleProduct('40000000-0000-4000-8000-000000000002', false, null); const nowUntracked=saleProduct('40000000-0000-4000-8000-000000000003',true,2);
  const data = { products: [tracked,untracked,nowUntracked], categories: [], users: [], inventoryMovements: [] }; const seller = { id: 'seller-1', name: 'Vendedora' };
  const input = validSale('50000000-0000-4000-8000-000000000003'); input.items.push({ productId: untracked.id, quantity: 3, unitPrice: 5 },{productId:nowUntracked.id,quantity:1,unitPrice:10}); input.amountReceived=40;
  const { sale } = createJsonSale(data,{id:'s'},seller,input,'2026-02-01T04:30:00.000Z'); nowUntracked.trackInventory=false;
  const voided = voidJsonSale(data,{id:'s'},sale.id,{id:'manager',name:'Admin'},'Devolución solicitada','2026-02-02T01:00:00.000Z');
  assert.equal(voided.status,'voided'); assert.equal(voided.voidReason,'Devolución solicitada'); assert.equal(tracked.stock,1); assert.equal(untracked.stock,null); assert.equal(nowUntracked.stock,1);
  assert.equal(data.inventoryMovements.length,3); assert.equal(data.inventoryMovements[0].type,'return'); assert.equal(data.inventoryMovements[0].reference,sale.number); assert.equal(data.inventoryMovements[0].createdBy,'manager');
  assert.throws(()=>voidJsonSale(data,{id:'s'},sale.id,{id:'manager'},'otra razón'),error=>error.status===409);
});

test('sales summaries exclude voided sales and use inclusive America/Bogota dates', () => {
  const completed={id:'sale-1',storeId:'s',number:'V-000001',createdAt:'2026-02-01T04:30:00.000Z',seller:{id:'seller-1',name:'Vendedora'},customer:{name:'Ana',document:'CC-1'},items:[{quantity:2}],total:30,paymentMethod:'cash',status:'completed'};
  const voided={...completed,id:'sale-2',number:'V-000002',createdAt:'2026-02-01T05:30:00.000Z',seller:{id:'seller-2',name:'Otro'},status:'voided'};
  const data={sales:[completed,voided],users:[{id:'seller-1',name:'Vendedora',role:'seller',active:true,storeIds:['s']}]};
  const result=filterJsonSales(data,{id:'s'},{id:'manager',role:'store_admin'},{from:'2026-01-31',to:'2026-01-31'});
  assert.equal(result.total,1); assert.equal(result.sales[0].id,'sale-1'); assert.equal(result.summary.count,1); assert.equal(result.summary.totalAmount,30); assert.equal(result.summary.units,2); assert.equal(result.summary.voidedCount,0);
  const all=filterJsonSales(data,{id:'s'},{id:'manager',role:'store_admin'},{from:'2026-01-31',to:'2026-02-01'});
  assert.equal(all.total,2); assert.equal(all.summary.voidedCount,1); assert.equal(all.summary.voidedAmount,30);
  const seller=filterJsonSales(data,{id:'s'},{id:'seller-1',role:'seller',name:'Vendedora'},{from:'2026-01-31',to:'2026-02-01',sellerId:'other'});
  assert.equal(seller.total,1); assert.equal(seller.sales[0].id,'sale-1');
});

test('JSON customers search accents and normalized document/phone, isolate stores, and reject duplicates', () => {
  const data={customers:[]};
  const customer=createJsonCustomer(data,'s',{name:'José Álvarez',documentType:'cc',document:'1.234-567',phone:'300 555-0123',email:'jose@example.test'});
  assert.equal(customer.documentType,'CC');
  assert.equal(listJsonCustomers(data,'s',{q:'jose alvarez'}).total,1);
  assert.equal(listJsonCustomers(data,'s',{q:'1234567'}).total,1);
  assert.equal(listJsonCustomers(data,'s',{q:'3005550123'}).total,1);
  assert.equal(listJsonCustomers(data,'other',{}).total,0);
  assert.throws(()=>createJsonCustomer(data,'s',{name:'Duplicado',document:'123 4567'}),error=>error.status===409&&error.customer.id===customer.id);
  assert.equal(createJsonCustomer(data,'other',{name:'Otra tienda',document:'1234567'}).name,'Otra tienda');
  const updated=patchJsonCustomer(data,'s',customer.id,{name:'María Álvarez'});
  assert.equal(updated.name,'María Álvarez');
});

test('JSON adapter serializes concurrent duplicate customer inserts', async () => {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'customers-json-'));
  const adapter=new JsonStore(path.join(directory,'store.json'));adapter.data={customers:[]};
  const outcomes=await Promise.allSettled([
    adapter.mutate(data=>createJsonCustomer(data,'s',{name:'Cliente 1',document:'99-888'})),
    adapter.mutate(data=>createJsonCustomer(data,'s',{name:'Cliente 2',document:'99888'})),
  ]);
  assert.equal(outcomes.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(outcomes.filter(result=>result.status==='rejected'&&result.reason.status===409).length,1);
  assert.equal(JSON.parse(await fs.readFile(adapter.file,'utf8')).customers.length,1);
  await fs.rm(directory,{recursive:true,force:true});
});

test('JSON POS stores an existing customer snapshot without changing it after customer edit', () => {
  const productId='40000000-0000-4000-8000-000000000001';
  const customer={id:'30000000-0000-4000-8000-000000000001',storeId:'s',name:'Ana Cliente',documentType:'CC',document:'1234',phone:'3001234567'};
  const data={customers:[customer],products:[saleProduct(productId,false,null)],categories:[],users:[],inventoryMovements:[]};
  const input=validSale('50000000-0000-4000-8000-000000000010');delete input.customer;input.customerId=customer.id;
  const {sale}=createJsonSale(data,{id:'s'},{id:'seller-1',name:'Vendedora'},input);
  assert.deepEqual(sale.customer,{id:customer.id,name:'Ana Cliente',document:'1234',phone:'3001234567'});
  patchJsonCustomer(data,'s',customer.id,{name:'Ana Editada'});
  assert.equal(sale.customer.name,'Ana Cliente');
  assert.throws(()=>createJsonSale(data,{id:'other'},{id:'seller-1'}, {...input,clientRequestId:'50000000-0000-4000-8000-000000000011'}),error=>error.status===404);
});

test('la venta acepta customerId dentro de customer, como lo envia la pantalla', () => {
  const customerId = '50000000-0000-4000-8000-0000000000aa';
  const parsed = validateSaleInput({ clientRequestId: '50000000-0000-4000-8000-0000000000ab', customer: { customerId, name: 'Ana' }, items: [{ productId: '50000000-0000-4000-8000-0000000000ac', quantity: 1, unitPrice: 10 }], paymentMethod: 'card' });
  assert.equal(parsed.customerId, customerId);
});
