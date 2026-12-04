import crypto from 'node:crypto';
import { cleanText, hashPassword } from './security.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAYMENT_METHODS = new Set(['cash', 'card', 'transfer', 'nequi', 'daviplata']);
const DOCUMENT_TYPES = new Set(['', 'CC', 'NIT', 'CE', 'PA', 'TI']);
const text = (value, max) => cleanText(value, max);
function fail(status, message, extra = {}) { const error = new Error(message); error.status = status; Object.assign(error, extra); throw error; }
function objectOrFail(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'El cuerpo debe ser un objeto JSON.'); return value; }
function uuidOrFail(value, label) { if (typeof value !== 'string' || !UUID.test(value)) fail(400, `${label} debe ser un UUID válido.`); return value; }
function dateInBogota() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
function escapeLike(value) { return value.replace(/[\\%_]/g, char => `\\${char}`); }

function customerJson(row) {
  return { id: row.id, name: row.name, documentType: row.documentType, document: row.document, phone: row.phone, email: row.email, address: row.address, notes: row.notes, createdAt: row.createdAt, updatedAt: row.updatedAt };
}
function saleJson(row, items) {
  const voidedBy = row.voidedById ? { id: row.voidedById, name: row.voidedByName } : null;
  return { id: row.id, number: row.number, createdAt: new Date(row.createdAt).toISOString(), seller: { id: row.sellerId, name: row.sellerName }, customer: row.customer, items, total: Number(row.total), paymentMethod: row.paymentMethod, amountReceived: Number(row.amountReceived), change: Number(row.changeAmount), paymentReference: row.paymentReference || '', notes: row.notes || '', status: row.status, voidedAt: row.voidedAt ? new Date(row.voidedAt).toISOString() : null, voidedBy, voidReason: row.voidReason || '' };
}
const SALE_SELECT = `SELECT id,number,created_at AS "createdAt",seller_id AS "sellerId",seller_name AS "sellerName",customer,total,total_units AS "totalUnits",payment_method AS "paymentMethod",amount_received AS "amountReceived",change_amount AS "changeAmount",payment_reference AS "paymentReference",notes,status,voided_at AS "voidedAt",voided_by_id AS "voidedById",voided_by_name AS "voidedByName",void_reason AS "voidReason" FROM pos_sales`;
async function readSale(client, storeId, saleId) {
  const row = (await client.query(`${SALE_SELECT} WHERE store_id=$1 AND id=$2`, [storeId, saleId])).rows[0];
  if (!row) return null;
  const rows = (await client.query('SELECT product_id AS "productId",name,sku,image_url AS "imageUrl",quantity,unit_price AS "unitPrice",list_price AS "listPrice",subtotal FROM pos_sale_items WHERE sale_id=$1 ORDER BY id', [row.id])).rows;
  const items = rows.map(item => ({ ...item, quantity: Number(item.quantity), unitPrice: Number(item.unitPrice), listPrice: Number(item.listPrice), subtotal: Number(item.subtotal) }));
  return saleJson(row, items);
}
function productCache(db, storeId, productId) { return db.data?.products?.find(product => product.id === productId && product.storeId === storeId); }
function syncMovementCache(db, movement) {
  if (!db.data) return;
  const row = { id: movement.id, storeId: movement.storeId, productId: movement.productId, type: movement.type, quantity: Number(movement.quantity), stockAfter: Number(movement.stockAfter), note: movement.note, reference: movement.reference, createdBy: movement.createdBy || null, createdAt: movement.createdAt };
  (db.data.inventoryMovements ||= []).unshift(row);
}
function numberParam(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}
function closeSellerSessions(sessions, sellerId) {
  for (const [token, user] of sessions) if (user.role === 'seller' && user.id === sellerId) sessions.delete(token);
}
function customerInput(input, current = {}) {
  const rawName = String(input.name ?? current.name ?? '').trim();
  if (!rawName || rawName.length > 120) fail(400, 'El nombre del cliente debe tener entre 1 y 120 caracteres.');
  const merged = {
    name: rawName,
    documentType: text(input.documentType ?? current.documentType, 8).toUpperCase(),
    document: text(input.document ?? current.document, 40),
    phone: text(input.phone ?? current.phone, 40),
    email: text(input.email ?? current.email, 160),
    address: text(input.address ?? current.address, 200),
    notes: text(input.notes ?? current.notes, 500),
  };
  if (!merged.name) fail(400, 'El nombre del cliente es obligatorio.');
  if (!DOCUMENT_TYPES.has(merged.documentType)) fail(400, 'El tipo de documento no es válido.');
  if (merged.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(merged.email)) fail(400, 'El correo electrónico no es válido.');
  return { ...merged, documentKey: merged.document.toLocaleUpperCase('es-CO').replace(/\s+/g, '') };
}
function publicCustomer(row) { return customerJson(row); }
function customerColumns(row) { return ['id','store_id AS "storeId"','name','document_type AS "documentType"','document','phone','email','address','notes','created_at AS "createdAt"','updated_at AS "updatedAt"'].join(','); }
async function duplicateCustomer(client, storeId, documentKey) {
  if (!documentKey) return null;
  return (await client.query(`SELECT ${customerColumns()} FROM pos_customers WHERE store_id=$1 AND document_key=$2`, [storeId, documentKey])).rows[0] || null;
}

async function createSaleTransaction(db, store, sessionUser, { requestId, items, total, units, amountReceived, paymentMethod, paymentReference, notes, customerId, customer }) {
  return db.exclusive(async () => {
    const client = await db.pool.connect(); let committed = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${store.id}:${requestId}`]);
      const prior = (await client.query(`${SALE_SELECT} WHERE store_id=$1 AND client_request_id=$2`, [store.id,requestId])).rows[0];
      if (prior) {
        const sale = await readSale(client,store.id,prior.id);
        await client.query('COMMIT'); committed = true;
        return { status:200, sale };
      }
      if (customerId) {
        const found = await client.query('SELECT id FROM pos_customers WHERE id=$1 AND store_id=$2', [customerId,store.id]);
        if (!found.rowCount) fail(404,'El cliente seleccionado ya no existe.');
      }
      const quantities = new Map();
      for (const item of items) quantities.set(item.productId,(quantities.get(item.productId)||0)+item.quantity);
      const productIds = [...quantities.keys()].sort();
      const products = (await client.query(`SELECT p.id,p.name,p.sku,p.image_url AS "imageUrl",p.price,p.stock,p.track_inventory AS "trackInventory",p.active,p.available FROM products p WHERE p.store_id=$1 AND p.id=ANY($2::uuid[]) ORDER BY p.id FOR UPDATE`, [store.id,productIds])).rows;
      const byId = new Map(products.map(product=>[product.id,product]));
      const missing=productIds.filter(productId=>{const product=byId.get(productId);return !product||!product.active||!product.available;}).map(productId=>({productId}));
      if (missing.length) fail(404,'Uno o más productos no existen o ya no están disponibles.',{items:missing});
      const insufficient=productIds.filter(productId=>{const product=byId.get(productId);return product.trackInventory&&Number(product.stock||0)<quantities.get(productId);}).map(productId=>({productId,available:Number(byId.get(productId).stock||0)}));
      if (insufficient.length) fail(409,'Stock insuficiente.',{items:insufficient});
      await client.query('INSERT INTO pos_sales_counters(store_id,last_number) VALUES($1,0) ON CONFLICT(store_id) DO NOTHING',[store.id]);
      const sequence=(await client.query('UPDATE pos_sales_counters SET last_number=last_number+1 WHERE store_id=$1 RETURNING last_number',[store.id])).rows[0].last_number;
      const number=`V-${String(sequence).padStart(6,'0')}`; const saleId=crypto.randomUUID();
      const sellerName=text(sessionUser.name||sessionUser.email||'Vendedor',120);
      const snapshot={name:customer.name,document:text(customer.document,40),phone:text(customer.phone,40)};
      await client.query('INSERT INTO pos_sales(id,store_id,number,client_request_id,seller_id,seller_name,customer_id,customer,total,total_units,payment_method,amount_received,change_amount,payment_reference,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',[saleId,store.id,number,requestId,sessionUser.id,sellerName,customerId,snapshot,total,units,paymentMethod,amountReceived,paymentMethod==='cash'?amountReceived-total:0,paymentReference,notes]);
      const changes=[];
      for (const productId of productIds) {
        const product=byId.get(productId);const quantity=quantities.get(productId);
        if (product.trackInventory) {
          const stockAfter=Number(product.stock||0)-quantity;
          const updated=(await client.query('UPDATE products SET stock=$1,updated_at=now() WHERE id=$2 AND store_id=$3 RETURNING updated_at AS "updatedAt"',[stockAfter,productId,store.id])).rows[0];
          const movement=(await client.query(`INSERT INTO inventory_movements(store_id,product_id,type,quantity,stock_after,note,reference,created_by) VALUES($1,$2,'sale',$3,$4,$5,$6,$7) RETURNING id,created_at AS "createdAt"`,[store.id,productId,-quantity,stockAfter,`Venta ${number}`,number,sessionUser.role==='seller'?null:sessionUser.id])).rows[0];
          changes.push({productId,quantity,stockAfter,updatedAt:updated.updatedAt,movement,note:`Venta ${number}`});
        }
      }
      for (const item of items) {
        const product=byId.get(item.productId);
        await client.query('INSERT INTO pos_sale_items(id,sale_id,product_id,name,sku,image_url,quantity,unit_price,list_price,subtotal,inventory_deducted) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[crypto.randomUUID(),saleId,item.productId,product.name,product.sku||'',product.imageUrl||'',item.quantity,item.unitPrice,Math.round(Number(product.price)),item.quantity*item.unitPrice,product.trackInventory===true]);
      }
      await client.query('COMMIT'); committed=true;
      for (const change of changes) {
        const cached=productCache(db,store.id,change.productId);if(cached)Object.assign(cached,{stock:change.stockAfter,updatedAt:change.updatedAt});
        syncMovementCache(db,{id:change.movement.id,storeId:store.id,productId:change.productId,type:'sale',quantity:-change.quantity,stockAfter:change.stockAfter,note:change.note,reference:number,createdBy:sessionUser.role==='seller'?null:sessionUser.id,createdAt:change.movement.createdAt});
      }
      return { status:201, sale:await readSale(db.pool,store.id,saleId) };
    } catch(error) { if (!committed) await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  });
}

async function voidSaleTransaction(db, store, sessionUser, saleId, reason) {
  return db.exclusive(async () => {
    const client=await db.pool.connect();let committed=false;
    try {
      await client.query('BEGIN');
      const saleRow=(await client.query(`${SALE_SELECT} WHERE store_id=$1 AND id=$2 FOR UPDATE`,[store.id,saleId])).rows[0];
      if(!saleRow)fail(404,'Venta no encontrada.');
      if(saleRow.status==='voided')fail(409,'La venta ya está anulada.');
      const lineItems=(await client.query('SELECT product_id AS "productId",quantity,inventory_deducted AS "inventoryDeducted" FROM pos_sale_items WHERE sale_id=$1 ORDER BY product_id',[saleId])).rows;
      const returns=new Map();for(const item of lineItems)if(item.inventoryDeducted)returns.set(item.productId,(returns.get(item.productId)||0)+Number(item.quantity));
      const productIds=[...returns.keys()].sort();
      const products=productIds.length?(await client.query('SELECT id,stock,track_inventory AS "trackInventory" FROM products WHERE store_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',[store.id,productIds])).rows:[];
      const byId=new Map(products.map(product=>[product.id,product]));const changes=[];
      for(const productId of productIds){
        const product=byId.get(productId);if(!product||!product.trackInventory)continue;
        const stockAfter=Number(product.stock||0)+returns.get(productId);
        const updated=(await client.query('UPDATE products SET stock=$1,updated_at=now() WHERE id=$2 AND store_id=$3 RETURNING updated_at AS "updatedAt"',[stockAfter,productId,store.id])).rows[0];
        const movement=(await client.query(`INSERT INTO inventory_movements(store_id,product_id,type,quantity,stock_after,note,reference,created_by) VALUES($1,$2,'return',$3,$4,$5,$6,$7) RETURNING id,created_at AS "createdAt"`,[store.id,productId,returns.get(productId),stockAfter,`Devolución por anulación ${saleRow.number}`,saleRow.number,sessionUser.id])).rows[0];
        changes.push({productId,stockAfter,updatedAt:updated.updatedAt,movement,quantity:returns.get(productId)});
      }
      await client.query('UPDATE pos_sales SET status=$1,voided_at=now(),voided_by_id=$2,voided_by_name=$3,void_reason=$4 WHERE store_id=$5 AND id=$6',['voided',sessionUser.id,text(sessionUser.name||sessionUser.email||'Administrador',120),reason,store.id,saleId]);
      await client.query('COMMIT');committed=true;
      for(const change of changes){
        const cached=productCache(db,store.id,change.productId);if(cached)Object.assign(cached,{stock:change.stockAfter,updatedAt:change.updatedAt});
        syncMovementCache(db,{id:change.movement.id,storeId:store.id,productId:change.productId,type:'return',quantity:change.quantity,stockAfter:change.stockAfter,note:`Devolución por anulación ${saleRow.number}`,reference:saleRow.number,createdBy:sessionUser.id,createdAt:change.movement.createdAt});
      }
      return { sale:await readSale(db.pool,store.id,saleId) };
    } catch(error){if(!committed)await client.query('ROLLBACK');throw error;}
    finally{client.release();}
  });
}

export async function findSellerForLogin(db, username) {
  if (!db.pool) return (db.data?.sellers || []).find(seller => seller.username === username && seller.active) || null;
  return (await db.pool.query('SELECT id,store_id AS "storeId",username,name,password_hash AS "passwordHash",active FROM pos_sellers WHERE username=$1 AND active=true ORDER BY created_at LIMIT 1', [username])).rows[0] || null;
}

export async function handlePosApi(context) {
  const { req, res, pathname, db, userFor, findStore, canAccess, body, send, sessions, user } = context;
  const route = pathname.replace(/^\/storeadmin\/api/, '') || '/';
  if (!['/sales', '/sales/products', '/sellers', '/customers'].some(prefix => route === prefix || route.startsWith(`${prefix}/`))) return false;
  if (!db.pool) { send(res, 501, { error: 'El módulo POS requiere el almacenamiento PostgreSQL del servidor.' }); return true; }
  const sessionUser = user || userFor(req);
  if (!sessionUser) { send(res, 401, { error: 'Autenticación requerida.' }); return true; }
  const url = new URL(req.url, 'http://localhost');
  const store = findStore(url.searchParams.get('storeId'));
  if (!store || !store.active) { send(res, 404, { error: 'Tienda no encontrada.' }); return true; }
  if (!canAccess(sessionUser, store.id)) { send(res, 403, { error: 'No tienes permiso para esta tienda.' }); return true; }
  const method = req.method;
  try {
    if (route === '/sales/products') {
      if (method !== 'GET') { send(res, 405, { error: 'Método no permitido.' }); return true; }
      const rows = (await db.pool.query(`SELECT p.id,p.name,p.sku,p.brand,p.category_id AS "categoryId",c.name AS "categoryName",p.price,p.image_url AS "imageUrl",p.gallery,p.track_inventory AS "trackInventory",p.stock,p.visible_in_store AS "visibleInStore" FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.store_id=$1 AND p.active=true AND p.available=true ORDER BY p.sort_order,p.name`, [store.id])).rows;
      send(res, 200, rows.map(row => ({ ...row, price: Math.round(Number(row.price)), stock: row.stock == null ? null : Number(row.stock), trackInventory: row.trackInventory === true, visibleInStore: row.visibleInStore !== false, gallery: row.gallery || [] })));
      return true;
    }
    if (route === '/sales' && method === 'POST') {
      const input = objectOrFail(await body(req));
      const requestId = uuidOrFail(input.clientRequestId, 'clientRequestId');
      const customer = input.customer || {};
      const customerName = String(customer.name ?? '').trim();
      if (!customerName || customerName.length > 120) fail(400, 'El nombre del cliente debe tener entre 1 y 120 caracteres.');
      if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) fail(400, 'Agrega entre 1 y 100 productos a la venta.');
      if (!PAYMENT_METHODS.has(input.paymentMethod)) fail(400, 'El medio de pago no es válido.');
      const items = input.items.map(item => {
        const productId = uuidOrFail(item?.productId, 'productId');
        if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 999) fail(400, 'La cantidad debe ser un entero entre 1 y 999.');
        if (!Number.isInteger(item.unitPrice) || item.unitPrice < 0 || item.unitPrice > 1_000_000_000) fail(400, 'El precio debe ser un entero entre 0 y 1.000.000.000 COP.');
        return { productId, quantity: item.quantity, unitPrice: item.unitPrice };
      });
      const total = items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
      const units = items.reduce((sum, item) => sum + item.quantity, 0);
      if (!Number.isSafeInteger(total)) fail(400, 'El total de la venta supera el límite permitido.');
      const amountReceived = input.paymentMethod === 'cash' ? input.amountReceived : total;
      if (!Number.isSafeInteger(amountReceived) || amountReceived < 0 || (input.paymentMethod === 'cash' && amountReceived < total)) fail(400, 'El dinero recibido debe ser un entero igual o mayor al total.');
      const paymentReference = text(input.paymentReference, 160);
      const notes = text(input.notes, 1000);
      const customerId = customer.customerId || null;
      if (customerId) uuidOrFail(customerId, 'customerId');
      const result = await createSaleTransaction(db, store, sessionUser, { requestId, items, total, units, amountReceived, paymentMethod: input.paymentMethod, paymentReference, notes, customerId, customer: { name: customerName, document: customer.document, phone: customer.phone } });
      send(res, result.status, { sale: result.sale });
      return true;
    }
    if (route === '/sales' && method === 'GET') {
      const status = url.searchParams.get('status') || 'all';
      if (!['all','completed','voided'].includes(status)) fail(400, 'El estado de la venta no es válido.');
      const payment = url.searchParams.get('paymentMethod') || '';
      if (payment && !PAYMENT_METHODS.has(payment)) fail(400, 'El medio de pago no es válido.');
      let from = url.searchParams.get('from'); let to = url.searchParams.get('to');
      if (!from && !to) from = to = dateInBogota();
      else { from ||= to; to ||= from; }
      if (!validDate(from) || !validDate(to) || from > to) fail(400, 'El rango de fechas no es válido.');
      const page = numberParam(url.searchParams.get('page'), 1, 1, 1_000_000);
      const pageSize = numberParam(url.searchParams.get('pageSize'), 25, 1, 100);
      const q = text(url.searchParams.get('q'), 160);
      const values = [store.id]; const conditions = ['s.store_id=$1'];
      const add = value => { values.push(value); return `$${values.length}`; };
      if (status !== 'all') conditions.push(`s.status=${add(status)}`);
      if (payment) conditions.push(`s.payment_method=${add(payment)}`);
      if (sessionUser.role === 'seller') conditions.push(`s.seller_id=${add(sessionUser.id)}`);
      else if (url.searchParams.get('sellerId')) { const sellerId = uuidOrFail(url.searchParams.get('sellerId'), 'sellerId'); conditions.push(`s.seller_id=${add(sellerId)}`); }
      if (q) { const query = add(`%${escapeLike(q)}%`); conditions.push(`(s.number ILIKE ${query} ESCAPE '\\' OR s.customer->>'name' ILIKE ${query} ESCAPE '\\' OR s.customer->>'document' ILIKE ${query} ESCAPE '\\')`); }
      conditions.push(`s.created_at >= (${add(from)}::date::timestamp AT TIME ZONE 'America/Bogota')`);
      conditions.push(`s.created_at < ((${add(to)}::date + interval '1 day')::timestamp AT TIME ZONE 'America/Bogota')`);
      const where = conditions.join(' AND ');
      const filterValues = [...values];
      const count = Number((await db.pool.query(`SELECT count(*)::int AS total FROM pos_sales s WHERE ${where}`, filterValues)).rows[0].total);
      const summaryRow = (await db.pool.query(`SELECT count(*) FILTER(WHERE s.status='completed')::int AS count,COALESCE(sum(s.total) FILTER(WHERE s.status='completed'),0)::bigint AS "totalAmount",COALESCE(sum(s.total_units) FILTER(WHERE s.status='completed'),0)::int AS units,count(*) FILTER(WHERE s.status='voided')::int AS "voidedCount",COALESCE(sum(s.total) FILTER(WHERE s.status='voided'),0)::bigint AS "voidedAmount" FROM pos_sales s WHERE ${where}`, filterValues)).rows[0];
      const completedWhere = `${where} AND s.status='completed'`;
      const limitIndex = values.length + 1; const offsetIndex = values.length + 2;
      const pageValues = [...values, pageSize, (page-1)*pageSize];
      const [payments, days, sellers, rows] = await Promise.all([
        db.pool.query(`SELECT s.payment_method AS method,count(*)::int AS count,COALESCE(sum(s.total),0)::bigint AS total FROM pos_sales s WHERE ${completedWhere} GROUP BY s.payment_method ORDER BY s.payment_method`, filterValues),
        db.pool.query(`SELECT to_char(s.created_at AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS date,count(*)::int AS count,COALESCE(sum(s.total),0)::bigint AS total FROM pos_sales s WHERE ${completedWhere} GROUP BY date ORDER BY date`, filterValues),
        db.pool.query(`SELECT s.seller_id AS "sellerId",s.seller_name AS name,count(*)::int AS count,COALESCE(sum(s.total),0)::bigint AS total FROM pos_sales s WHERE ${completedWhere} GROUP BY s.seller_id,s.seller_name ORDER BY s.seller_name`, filterValues),
        db.pool.query(`${SALE_SELECT} s WHERE ${where} ORDER BY s.created_at DESC,s.id DESC LIMIT $${limitIndex} OFFSET $${offsetIndex}`, pageValues),
      ]);
      const saleIds = rows.rows.map(row => row.id);
      const itemRows = saleIds.length ? (await db.pool.query('SELECT sale_id AS "saleId",product_id AS "productId",name,sku,image_url AS "imageUrl",quantity,unit_price AS "unitPrice",list_price AS "listPrice",subtotal FROM pos_sale_items WHERE sale_id=ANY($1::uuid[]) ORDER BY id', [saleIds])).rows : [];
      const itemsBySale = new Map();
      for (const item of itemRows) { if (!itemsBySale.has(item.saleId)) itemsBySale.set(item.saleId, []); itemsBySale.get(item.saleId).push({ productId: item.productId, name: item.name, sku: item.sku, imageUrl: item.imageUrl, quantity: Number(item.quantity), unitPrice: Number(item.unitPrice), listPrice: Number(item.listPrice), subtotal: Number(item.subtotal) }); }
      const saleList = rows.rows.map(row => saleJson(row, itemsBySale.get(row.id) || []));
      const sellerRows = (await db.pool.query(`SELECT id,name FROM pos_sellers WHERE store_id=$1 UNION SELECT u.id,u.email AS name FROM users u JOIN store_members m ON m.user_id=u.id WHERE m.store_id=$1 AND u.role='store_admin' ORDER BY name`, [store.id])).rows;
      send(res, 200, { sales: saleList, total: count, page, pageSize, summary: { count: Number(summaryRow.count), totalAmount: Number(summaryRow.totalAmount), units: Number(summaryRow.units), byPaymentMethod: payments.rows.map(row => ({ ...row, total: Number(row.total) })), byDay: days.rows.map(row => ({ ...row, total: Number(row.total) })), bySeller: sellers.rows.map(row => ({ ...row, total: Number(row.total) })), voidedCount: Number(summaryRow.voidedCount), voidedAmount: Number(summaryRow.voidedAmount) }, sellers: sellerRows });
      return true;
    }
    if (route.startsWith('/sales/') && route.endsWith('/void') && method === 'POST') {
      if (!['store_admin','master'].includes(sessionUser.role)) fail(403, 'Solo administración puede anular ventas.');
      const parts = route.split('/').filter(Boolean); const saleId = uuidOrFail(parts[1], 'saleId'); const input = objectOrFail(await body(req)); const reason = String(input.reason ?? '').trim();
      if (reason.length < 3 || reason.length > 300) fail(400, 'El motivo debe tener entre 3 y 300 caracteres.');
      const result = await voidSaleTransaction(db, store, sessionUser, saleId, reason);
      send(res,200,{ sale: result.sale });
      return true;
    }
    if (route === '/sellers') {
      if (!['store_admin','master'].includes(sessionUser.role)) fail(403, 'Solo administración puede gestionar vendedores.');
      if (method === 'GET') {
        const rows = (await db.pool.query('SELECT id,username,name,active,created_at AS "createdAt" FROM pos_sellers WHERE store_id=$1 ORDER BY name,username', [store.id])).rows;
        send(res,200,rows); return true;
      }
      if (method === 'POST') {
        const input = objectOrFail(await body(req)); const name = String(input.name ?? '').trim(); const username = String(input.username ?? '').trim().toLowerCase(); const password = String(input.password || '');
        if (!name || name.length > 120) fail(400, 'El nombre del vendedor debe tener entre 1 y 120 caracteres.');
        if (username.length < 3 || username.length > 80 || !/^[a-z0-9._@-]+$/.test(username)) fail(400, 'El usuario debe tener 3 a 80 caracteres: minúsculas, números, punto, guion, guion bajo o @.');
        if (password.length < 8) fail(400, 'La contraseña debe tener al menos 8 caracteres.');
        const row = (await db.pool.query('INSERT INTO pos_sellers(id,store_id,username,name,password_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT(username) DO NOTHING RETURNING id,username,name,active,created_at AS "createdAt"', [crypto.randomUUID(),store.id,username,name,hashPassword(password)])).rows[0];
        if (!row) fail(409, 'Ese nombre de usuario ya está registrado.');
        send(res,201,row); return true;
      }
      send(res,405,{ error:'Método no permitido.' }); return true;
    }
    if (route.startsWith('/sellers/')) {
      if (!['store_admin','master'].includes(sessionUser.role)) fail(403, 'Solo administración puede gestionar vendedores.');
      if (method !== 'PATCH') { send(res,405,{ error:'Método no permitido.' }); return true; }
      const sellerId = uuidOrFail(route.slice('/sellers/'.length),'sellerId'); const input = objectOrFail(await body(req));
      const current = (await db.pool.query('SELECT id,username,name,password_hash AS "passwordHash",active FROM pos_sellers WHERE id=$1 AND store_id=$2', [sellerId,store.id])).rows[0];
      if (!current) fail(404,'Vendedor no encontrado.');
      const name = input.name === undefined ? current.name : String(input.name ?? '').trim();
      if (!name || name.length > 120) fail(400,'El nombre del vendedor debe tener entre 1 y 120 caracteres.');
      if (input.active !== undefined && typeof input.active !== 'boolean') fail(400,'active debe ser booleano.');
      let passwordHash = current.passwordHash; let credentialChanged = false;
      if (input.password !== undefined) { const password=String(input.password); if (password.length<8) fail(400,'La contraseña debe tener al menos 8 caracteres.'); passwordHash=hashPassword(password); credentialChanged=true; }
      const active = input.active === undefined ? current.active : input.active;
      if (active !== current.active) credentialChanged=true;
      const row = (await db.pool.query('UPDATE pos_sellers SET name=$1,password_hash=$2,active=$3,updated_at=now() WHERE id=$4 AND store_id=$5 RETURNING id,username,name,active,created_at AS "createdAt"', [name,passwordHash,active,sellerId,store.id])).rows[0];
      if (credentialChanged) closeSellerSessions(sessions,sellerId);
      send(res,200,row); return true;
    }
    if (route === '/customers') {
      if (method === 'GET') {
        const page = numberParam(url.searchParams.get('page'),1,1,1_000_000); const pageSize = numberParam(url.searchParams.get('pageSize'),20,1,100); const q=text(url.searchParams.get('q'),160);
        const params=[store.id]; let where='store_id=$1';
        if (q) { params.push(`%${escapeLike(q)}%`); const n=`$${params.length}`; where += ` AND (name ILIKE ${n} ESCAPE '\\' OR document ILIKE ${n} ESCAPE '\\' OR phone ILIKE ${n} ESCAPE '\\')`; }
        const total=Number((await db.pool.query(`SELECT count(*)::int AS total FROM pos_customers WHERE ${where}`,params)).rows[0].total);
        const rows=(await db.pool.query(`SELECT ${customerColumns()} FROM pos_customers WHERE ${where} ORDER BY name,id LIMIT $${params.length+1} OFFSET $${params.length+2}`, [...params,pageSize,(page-1)*pageSize])).rows;
        send(res,200,{ customers:rows.map(publicCustomer),total,page,pageSize }); return true;
      }
      if (method === 'POST') {
        const input=customerInput(objectOrFail(await body(req))); const id=crypto.randomUUID();
        try {
          const row=(await db.pool.query(`INSERT INTO pos_customers(id,store_id,name,document_type,document,document_key,phone,email,address,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${customerColumns()}`, [id,store.id,input.name,input.documentType,input.document,input.documentKey,input.phone,input.email,input.address,input.notes])).rows[0];
          send(res,201,{ customer:publicCustomer(row) }); return true;
        } catch(error) { if (error.code !== '23505' || !input.documentKey) throw error; const existing=await duplicateCustomer(db.pool,store.id,input.documentKey); fail(409,'Ya existe un cliente con ese documento.',{ customer: existing ? publicCustomer(existing) : null }); }
      }
      send(res,405,{ error:'Método no permitido.' }); return true;
    }
    if (route.startsWith('/customers/')) {
      if (method !== 'PATCH') { send(res,405,{ error:'Método no permitido.' }); return true; }
      const customerId=uuidOrFail(route.slice('/customers/'.length),'customerId'); const input=objectOrFail(await body(req));
      const current=(await db.pool.query(`SELECT ${customerColumns()},document_key AS "documentKey" FROM pos_customers WHERE id=$1 AND store_id=$2`, [customerId,store.id])).rows[0];
      if (!current) fail(404,'Cliente no encontrado.');
      const values=customerInput(input,current);
      try {
        const row=(await db.pool.query(`UPDATE pos_customers SET name=$1,document_type=$2,document=$3,document_key=$4,phone=$5,email=$6,address=$7,notes=$8,updated_at=now() WHERE id=$9 AND store_id=$10 RETURNING ${customerColumns()}`, [values.name,values.documentType,values.document,values.documentKey,values.phone,values.email,values.address,values.notes,customerId,store.id])).rows[0];
        send(res,200,{ customer:publicCustomer(row) }); return true;
      } catch(error) { if (error.code !== '23505' || !values.documentKey) throw error; const existing=await duplicateCustomer(db.pool,store.id,values.documentKey); fail(409,'Ya existe un cliente con ese documento.',{ customer: existing ? publicCustomer(existing) : null }); }
    }
    return false;
  } catch(error) {
    const status=Number(error.status) || 500;
    send(res,status,{ error:status===500?'No se pudo completar la operación POS.':error.message,...(error.items?{items:error.items}:{}),...(error.customer?{customer:error.customer}:{}) });
    return true;
  }
}
