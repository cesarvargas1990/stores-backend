import fs from 'node:fs/promises';
import pg from 'pg';
import crypto from 'node:crypto';
import { SalesError, productLine, saleDateRange, validateSaleInput } from './sales.js';
import { customerMatches, customerView, duplicateCustomerError, normalizedCustomerInput } from './customers.js';

const { Pool } = pg;
const schemaUrl = new URL('../db/schema.sql', import.meta.url);

export class PostgresStore {
  constructor(connectionString) { this.pool = new Pool({ connectionString }); this.data = null; this.writeQueue = Promise.resolve(); }
  exclusive(fn) { const operation = this.writeQueue.then(fn); this.writeQueue = operation.catch(() => {}); return operation; }
  async init(seed) {
    await this.pool.query(await fs.readFile(schemaUrl, 'utf8'));
    const existing = await this.pool.query('SELECT id FROM stores LIMIT 1');
    if (!existing.rowCount) { this.data = seed(); await this.save(); }
    else {
      await this.pool.query(`INSERT INTO brands(id,store_id,name,description,image_url,active,sort_order)
        SELECT gen_random_uuid(), product.store_id, brand_name, '', '', true, row_number() OVER (PARTITION BY product.store_id ORDER BY brand_name)
        FROM (
          SELECT DISTINCT p.store_id,
            CASE WHEN c.name = 'iPhone' THEN 'Apple'
                 WHEN c.name IN ('Ariana Grande','Bath and Body Works','EOS','Kiko Milano','sol de janeiro','Vaseline','Victoria Secret - PINK') THEN c.name
                 ELSE btrim(p.brand) END AS brand_name
          FROM products p LEFT JOIN categories c ON c.id = p.category_id
        ) product
        WHERE product.brand_name <> ''
        ON CONFLICT (store_id, lower(name)) DO NOTHING`);
      await this.reload();
    }
    return this.data;
  }
  async reload() {
    const q = async (sql, params = []) => (await this.pool.query(sql, params)).rows;
    const stores = await q('SELECT id,name,slug,origin,api_key AS "apiKey",active,created_at AS "createdAt",updated_at AS "updatedAt" FROM stores');
    const users = await q('SELECT id,email,password_hash AS "passwordHash",name,active,role,created_at AS "createdAt",updated_at AS "updatedAt" FROM users');
    const members = await q('SELECT store_id AS "storeId",user_id AS "userId" FROM store_members');
    for (const user of users) user.storeIds = members.filter(m => m.userId === user.id).map(m => m.storeId);
    for (const user of users) if (user.role === 'master') user.storeIds = ['*'];
    const categories = await q('SELECT id,store_id AS "storeId",name,description,image_url AS "imageUrl",active,sort_order AS "sortOrder",created_at AS "createdAt",updated_at AS "updatedAt" FROM categories');
    const brands = await q('SELECT id,store_id AS "storeId",name,description,image_url AS "imageUrl",active,sort_order AS "sortOrder",created_at AS "createdAt",updated_at AS "updatedAt" FROM brands');
    const products = await q('SELECT id,store_id AS "storeId",name,description,details_html AS "detailsHtml",brand,category_id AS "categoryId",price,previous_price AS "previousPrice",image_url AS "imageUrl",gallery,active,available,featured,badge,sku,stock,visible_in_store AS "visibleInStore",track_inventory AS "trackInventory",fallback,sort_order AS "sortOrder",created_at AS "createdAt",updated_at AS "updatedAt" FROM products');
    for (const product of products) { product.price = Number(product.price); if (product.previousPrice !== null) product.previousPrice = Number(product.previousPrice); }
    const settingRows = await q('SELECT store_id AS "storeId",data,updated_at AS "updatedAt" FROM store_settings');
    const inventoryMovements = await q('SELECT id,store_id AS "storeId",product_id AS "productId",type,quantity,stock_after AS "stockAfter",note,reference,created_by AS "createdBy",created_at AS "createdAt" FROM inventory_movements ORDER BY created_at DESC');
    this.data = { version: 1, stores, users, categories, brands, products, inventoryMovements, settings: settingRows.map(row => ({ storeId: row.storeId, ...row.data, updatedAt: row.updatedAt })) };
  }
  async save() {
    return this.exclusive(async () => {
      const snapshot = structuredClone(this.data);
      return this.saveSnapshot(snapshot);
    });
  }
  async mutate(fn) {
    return this.exclusive(async () => {
      const result = await fn(this.data);
      await this.saveSnapshot(structuredClone(this.data));
      return result;
    });
  }
  async saveSnapshot(data) {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); await client.query('TRUNCATE store_members, store_settings, products, brands, categories, stores, users CASCADE');
      for (const user of data.users) { await client.query('INSERT INTO users(id,email,password_hash,name,active,role,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [user.id,user.email,user.passwordHash,user.name || '',user.active !== false,user.role,user.createdAt,user.updatedAt || user.createdAt]); }
      for (const store of data.stores) { await client.query('INSERT INTO stores(id,name,slug,origin,api_key,active,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [store.id,store.name,store.slug,store.origin,store.apiKey,store.active,store.createdAt,store.updatedAt]); }
      for (const user of data.users) for (const storeId of user.storeIds || []) if (storeId !== '*') await client.query('INSERT INTO store_members(store_id,user_id) VALUES($1,$2)', [storeId,user.id]);
      for (const category of data.categories) await client.query('INSERT INTO categories(id,store_id,name,description,image_url,active,sort_order,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [category.id,category.storeId,category.name,category.description || '',category.imageUrl || '',category.active,category.sortOrder,category.createdAt,category.updatedAt]);
      for (const brand of data.brands || []) await client.query('INSERT INTO brands(id,store_id,name,description,image_url,active,sort_order,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [brand.id,brand.storeId,brand.name,brand.description || '',brand.imageUrl || '',brand.active,brand.sortOrder,brand.createdAt,brand.updatedAt]);
      for (const product of data.products) await client.query('INSERT INTO products(id,store_id,category_id,name,description,details_html,brand,price,previous_price,image_url,gallery,active,available,featured,badge,sku,stock,visible_in_store,track_inventory,fallback,sort_order,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)', [product.id,product.storeId,product.categoryId,product.name,product.description || '',product.detailsHtml || '',product.brand || '',product.price,product.previousPrice || null,product.imageUrl || '',JSON.stringify(product.gallery || []),product.active,product.available,product.featured,product.badge || '',product.sku || '',product.stock,product.visibleInStore !== false,product.trackInventory === true,product.fallback || '🛍️',product.sortOrder,product.createdAt,product.updatedAt]);
      for (const movement of data.inventoryMovements || []) await client.query('INSERT INTO inventory_movements(id,store_id,product_id,type,quantity,stock_after,note,reference,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [movement.id,movement.storeId,movement.productId,movement.type,movement.quantity,movement.stockAfter,movement.note || '',movement.reference || '',movement.createdBy || null,movement.createdAt]);
      for (const settings of data.settings) { const { storeId, ...values } = settings; await client.query('INSERT INTO store_settings(store_id,data,updated_at) VALUES($1,$2,$3)', [storeId,JSON.stringify(values),settings.updatedAt || new Date().toISOString()]); }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async createOrder(store, items, reference = '', customer = {}) {
    return this.exclusive(async () => {
    const quantities = new Map();
    for (const item of items) quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
    items = [...quantities].map(([productId, quantity]) => ({ productId, quantity })).sort((a, b) => a.productId.localeCompare(b.productId));
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      const changes = [];
      for (const item of items) {
        const row = (await client.query('SELECT id,stock,track_inventory AS "trackInventory",active,available,visible_in_store AS "visibleInStore" FROM products WHERE id=$1 AND store_id=$2 FOR UPDATE', [item.productId, store.id])).rows[0];
        if (!row || !row.active || !row.available || !row.visibleInStore) { const error = new Error('Producto no disponible.'); error.status = 404; error.items = [{ productId: item.productId, available: 0 }]; throw error; }
        if (row.trackInventory && (row.stock ?? 0) < item.quantity) { const error = new Error('Stock insuficiente.'); error.status = 409; error.items = [{ productId: item.productId, available: row.stock ?? 0 }]; throw error; }
        const after = row.trackInventory ? (row.stock ?? 0) - item.quantity : row.stock;
        if (row.trackInventory) {
          const updated = (await client.query('UPDATE products SET stock=$1,updated_at=now() WHERE id=$2 RETURNING updated_at AS "updatedAt"', [after, item.productId])).rows[0];
          const movement = (await client.query("INSERT INTO inventory_movements(store_id,product_id,type,quantity,stock_after,note,reference) VALUES($1,$2,'sale',$3,$4,$5,$6) RETURNING id,created_at AS \"createdAt\"", [store.id,item.productId,-item.quantity,after,customer.name ? `Pedido de ${String(customer.name).slice(0,120)}` : 'Pedido público',reference])).rows[0];
          changes.push({ productId: item.productId, quantity: item.quantity, stockAfter: after, updatedAt: updated.updatedAt, movementId: movement.id, createdAt: movement.createdAt, note: customer.name ? `Pedido de ${String(customer.name).slice(0,120)}` : 'Pedido público' });
        } else {
          changes.push({ productId: item.productId, quantity: item.quantity, stockAfter: row.stock ?? null, updatedAt: null });
        }
      }
      await client.query('COMMIT');
      committed = true;
      const result = [];
      for (const change of changes) {
        const product = this.data.products.find(item => item.id === change.productId && item.storeId === store.id);
        if (change.updatedAt) {
          // Delta relativo: conserva un ajuste del panel que esté en memoria pendiente de guardar.
          if (product) { product.stock = Math.max(0, (product.stock ?? 0) - change.quantity); product.updatedAt = change.updatedAt; }
          (this.data.inventoryMovements ||= []).unshift({ id: change.movementId, storeId: store.id, productId: change.productId, type: 'sale', quantity: -change.quantity, stockAfter: change.stockAfter, note: change.note, reference, createdBy: null, createdAt: change.createdAt });
        }
        result.push({ productId: change.productId, quantity: change.quantity, stockAfter: change.stockAfter });
      }
      return result;
    } catch (error) { if (!committed) await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    });
  }
  async listCustomers(storeId, query = {}) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const pageSize = Math.min(50, Math.max(1, Math.floor(Number(query.pageSize) || 20)));
    const rows = (await this.pool.query('SELECT id,store_id AS "storeId",name,document_type AS "documentType",document,phone,email,address,notes,created_at AS "createdAt",updated_at AS "updatedAt" FROM customers WHERE store_id=$1', [storeId])).rows;
    const matches = rows.filter(customer => !query.q || customerMatches(customer,query.q));
    matches.sort((a,b) => a.name.localeCompare(b.name,'es') || a.id.localeCompare(b.id));
    return { customers: matches.slice((page - 1) * pageSize,page * pageSize).map(customerView), total: matches.length, page, pageSize };
  }
  async createCustomer(storeId, input) {
    const fields = normalizedCustomerInput(input);
    const client = await this.pool.connect(); let committed = false;
    try {
      await client.query('BEGIN');
      const row = (await client.query('INSERT INTO customers(id,store_id,name,document_type,document,phone,email,address,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,name,document_type AS "documentType",document,phone,email,address,notes,created_at AS "createdAt",updated_at AS "updatedAt"', [crypto.randomUUID(),storeId,fields.name,fields.documentType,fields.document,fields.phone,fields.email,fields.address,fields.notes])).rows[0];
      await client.query('COMMIT'); committed=true; return customerView(row);
    } catch (error) {
      if (!committed) await client.query('ROLLBACK');
      if (duplicateCustomerError(error)) {
        const duplicate = await this.pool.query("SELECT id,name,document_type AS \"documentType\",document,phone,email,address,notes,created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM customers WHERE store_id=$1 AND lower(regexp_replace(btrim(document), '[.[:space:]-]', '', 'g'))=lower(regexp_replace(btrim($2), '[.[:space:]-]', '', 'g')) LIMIT 1", [storeId,fields.document]);
        throw new SalesError(409,'Ya existe un cliente con ese documento.',{customer:duplicate.rows[0]?customerView(duplicate.rows[0]):null});
      }
      throw error;
    } finally { client.release(); }
  }
  async patchCustomer(storeId, customerId, input) {
    const fields = normalizedCustomerInput(input,true);
    if (!Object.keys(fields).length) throw new SalesError(400,'Envía al menos un campo para actualizar.');
    const client = await this.pool.connect(); let committed = false;
    try {
      await client.query('BEGIN');
      const assignments=[]; const params=[customerId,storeId];
      const columns={name:'name',documentType:'document_type',document:'document',phone:'phone',email:'email',address:'address',notes:'notes'};
      for(const [key,value] of Object.entries(fields)){params.push(value);assignments.push(`${columns[key]}=$${params.length}`);}
      const row=(await client.query(`UPDATE customers SET ${assignments.join(',')},updated_at=now() WHERE id=$1 AND store_id=$2 RETURNING id,name,document_type AS "documentType",document,phone,email,address,notes,created_at AS "createdAt",updated_at AS "updatedAt"`,params)).rows[0];
      if(!row)throw new SalesError(404,'Cliente no encontrado.');
      await client.query('COMMIT');committed=true;return customerView(row);
    }catch(error){
      if(!committed)await client.query('ROLLBACK');
      if(duplicateCustomerError(error)){
        const duplicate=await this.pool.query("SELECT id,name,document_type AS \"documentType\",document,phone,email,address,notes,created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM customers WHERE store_id=$1 AND lower(regexp_replace(btrim(document), '[.[:space:]-]', '', 'g'))=lower(regexp_replace(btrim($2), '[.[:space:]-]', '', 'g')) AND id<>$3 LIMIT 1",[storeId,fields.document,customerId]);
        throw new SalesError(409,'Ya existe un cliente con ese documento.',{customer:duplicate.rows[0]?customerView(duplicate.rows[0]):null});
      }
      throw error;
    }finally{client.release();}
  }
  async createSale(store, seller, rawInput) {
    return this.exclusive(async () => {
      const input = validateSaleInput(rawInput); const client = await this.pool.connect(); let committed = false;
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${store.id}:${input.clientRequestId}`]);
        const existing = (await client.query('SELECT id FROM sales WHERE store_id=$1 AND client_request_id=$2', [store.id,input.clientRequestId])).rows[0];
        if (existing) { const sale = await this.loadSale(client, existing.id); await client.query('COMMIT'); committed = true; return { sale, replay: true }; }
        let saleCustomer = input.customer;
        if (input.customerId) {
          const row = (await client.query('SELECT id,name,document,phone FROM customers WHERE id=$1 AND store_id=$2 FOR SHARE', [input.customerId,store.id])).rows[0];
          if (!row) throw new SalesError(404, 'Cliente no encontrado.');
          saleCustomer = { id: row.id, name: row.name, document: row.document || '', phone: row.phone || '' };
        }
        const quantities = new Map(); for (const item of input.items) quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
        const productIds = [...quantities.keys()].sort();
        const rows = (await client.query('SELECT id,name,sku,image_url AS "imageUrl",price,stock,track_inventory AS "trackInventory",active,available FROM products WHERE store_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [store.id,productIds])).rows;
        const byId = new Map(rows.map(row => [row.id,row]));
        const invalid = productIds.filter(productId => { const product = byId.get(productId); return !product || !product.active || !product.available; });
        if (invalid.length) throw new SalesError(404, 'Hay productos inexistentes o inactivos.', { items: invalid.map(productId => ({ productId })) });
        const shortages = productIds.filter(productId => { const product = byId.get(productId); return product.trackInventory && (product.stock ?? 0) < quantities.get(productId); }).map(productId => ({ productId, available: byId.get(productId).stock ?? 0 }));
        if (shortages.length) throw new SalesError(409, 'Stock insuficiente.', { items: shortages });
        await client.query('INSERT INTO sale_sequences(store_id,last_number) VALUES($1,0) ON CONFLICT(store_id) DO NOTHING', [store.id]);
        const sequenceRow = (await client.query('SELECT last_number FROM sale_sequences WHERE store_id=$1 FOR UPDATE', [store.id])).rows[0];
        const nextNumber = sequenceRow.last_number + 1; const number = `V-${String(nextNumber).padStart(6,'0')}`;
        await client.query('UPDATE sale_sequences SET last_number=$1 WHERE store_id=$2', [nextNumber,store.id]);
        const saleId = crypto.randomUUID();
        const inserted = (await client.query('INSERT INTO sales(id,store_id,number,client_request_id,seller_id,seller_name,customer_id,customer_name,customer_document,customer_phone,total,payment_method,amount_received,change_amount,payment_reference,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING created_at AS "createdAt"', [saleId,store.id,number,input.clientRequestId,seller.id,seller.name || seller.email || 'Vendedor',saleCustomer.id,saleCustomer.name,saleCustomer.document,saleCustomer.phone,input.total,input.paymentMethod,input.amountReceived,input.change,input.paymentReference,input.notes])).rows[0];
        const lines = input.items.map(item => ({ ...productLine(byId.get(item.productId), item), inventoryDeducted: byId.get(item.productId).trackInventory === true }));
        for (const [index,line] of lines.entries()) await client.query('INSERT INTO sale_items(id,sale_id,product_id,item_index,name,sku,image_url,quantity,unit_price,list_price,subtotal,inventory_deducted) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [crypto.randomUUID(),saleId,line.productId,index,line.name,line.sku,line.imageUrl,line.quantity,line.unitPrice,line.listPrice,line.subtotal,line.inventoryDeducted]);
        const movements = [];
        for (const productId of productIds) {
          const product = byId.get(productId); if (!product.trackInventory) continue;
          const quantity = quantities.get(productId); const stockAfter = (product.stock ?? 0) - quantity;
          const updated = (await client.query('UPDATE products SET stock=$1,updated_at=now() WHERE id=$2 RETURNING updated_at AS "updatedAt"', [stockAfter,productId])).rows[0];
          const movement = (await client.query("INSERT INTO inventory_movements(store_id,product_id,type,quantity,stock_after,note,reference,created_by) VALUES($1,$2,'sale',$3,$4,$5,$6,$7) RETURNING id,created_at AS \"createdAt\"", [store.id,productId,-quantity,stockAfter,`Venta ${number}`,number,seller.id])).rows[0];
          movements.push({ productId, stockAfter, updatedAt: updated.updatedAt, movementId: movement.id, createdAt: movement.createdAt, quantity });
        }
        await client.query('COMMIT'); committed = true;
        for (const change of movements) {
          const product = this.data.products.find(candidate => candidate.id === change.productId && candidate.storeId === store.id);
          if (product) { product.stock = change.stockAfter; product.updatedAt = change.updatedAt; }
          (this.data.inventoryMovements ||= []).unshift({ id: change.movementId, storeId: store.id, productId: change.productId, type: 'sale', quantity: -change.quantity, stockAfter: change.stockAfter, note: `Venta ${number}`, reference: number, createdBy: seller.id, createdAt: change.createdAt });
        }
        return { sale: { id: saleId, number, createdAt: inserted.createdAt.toISOString(), seller: { id: seller.id, name: seller.name || seller.email || 'Vendedor' }, customer: saleCustomer, items: lines.map(({inventoryDeducted,...line})=>line), total: input.total, paymentMethod: input.paymentMethod, amountReceived: input.amountReceived, change: input.change, paymentReference: input.paymentReference, notes: input.notes, status: 'completed', voidedAt: null, voidedBy: null, voidReason: '' }, replay: false };
      } catch (error) { if (!committed) await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    });
  }
  async loadSale(client, saleId) {
    const row = (await client.query('SELECT id,number,created_at AS "createdAt",seller_id AS "sellerId",seller_name AS "sellerName",customer_id AS "customerId",customer_name AS "customerName",customer_document AS "customerDocument",customer_phone AS "customerPhone",total,payment_method AS "paymentMethod",amount_received AS "amountReceived",change_amount AS "change",payment_reference AS "paymentReference",notes,status,voided_at AS "voidedAt",voided_by_id AS "voidedById",voided_by_name AS "voidedByName",void_reason AS "voidReason" FROM sales WHERE id=$1', [saleId])).rows[0];
    const items = (await client.query('SELECT product_id AS "productId",name,sku,image_url AS "imageUrl",quantity,unit_price AS "unitPrice",list_price AS "listPrice",subtotal,inventory_deducted AS "inventoryDeducted" FROM sale_items WHERE sale_id=$1 ORDER BY item_index', [saleId])).rows.map(item => ({ ...item, unitPrice: Number(item.unitPrice), listPrice: Number(item.listPrice), subtotal: Number(item.subtotal) }));
    return { id: row.id, number: row.number, createdAt: row.createdAt.toISOString(), seller: { id: row.sellerId, name: row.sellerName }, customer: { id: row.customerId || null, name: row.customerName, document: row.customerDocument, phone: row.customerPhone }, items: items.map(({inventoryDeducted,...item})=>item), total: Number(row.total), paymentMethod: row.paymentMethod, amountReceived: Number(row.amountReceived), change: Number(row.change), paymentReference: row.paymentReference, notes: row.notes, status: row.status, voidedAt: row.voidedAt?.toISOString() || null, voidedBy: row.voidedById ? { id: row.voidedById, name: row.voidedByName } : null, voidReason: row.voidReason };
  }
  async listSales(store, user, query) {
    const { from, to } = saleDateRange(query.from, query.to); const page = Math.max(1, Math.floor(Number(query.page) || 1)); const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query.pageSize) || 25)));
    const params = [store.id,from,to]; const where = ['s.store_id=$1', "s.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Bogota')", "s.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Bogota')"];
    if (query.paymentMethod) { params.push(query.paymentMethod); where.push(`s.payment_method=$${params.length}`); }
    if (user.role === 'seller') { params.push(user.id); where.push(`s.seller_id=$${params.length}`); }
    else if (query.sellerId) { params.push(query.sellerId); where.push(`s.seller_id=$${params.length}`); }
    if (query.q) { params.push(`%${String(query.q).trim()}%`); where.push(`(s.number ILIKE $${params.length} OR s.customer_name ILIKE $${params.length} OR s.customer_document ILIKE $${params.length})`); }
    const predicate = where.join(' AND '); const status = query.status || 'all';
    if (!['all','completed','voided'].includes(status)) throw new SalesError(400, 'status debe ser all, completed o voided.');
    const totalPredicate = status === 'all' ? predicate : `${predicate} AND s.status='${status}'`;
    const count = Number((await this.pool.query(`SELECT count(*)::int AS count FROM sales s WHERE ${totalPredicate}`, params)).rows[0].count);
    const summaryWhere = `${predicate} AND s.status='completed'`;
    const summaryRow = (await this.pool.query(`SELECT count(*)::int AS count, COALESCE(sum(s.total),0)::bigint AS total_amount, COALESCE(sum((SELECT sum(si.quantity) FROM sale_items si WHERE si.sale_id=s.id)),0)::bigint AS units FROM sales s WHERE ${summaryWhere}`, params)).rows[0];
    const voidedRow = (await this.pool.query(`SELECT count(*)::int AS count,COALESCE(sum(s.total),0)::bigint AS amount FROM sales s WHERE ${predicate} AND s.status='voided'`,params)).rows[0];
    const byPaymentMethod = (await this.pool.query(`SELECT s.payment_method AS method,count(*)::int AS count,sum(s.total)::bigint AS total FROM sales s WHERE ${summaryWhere} GROUP BY s.payment_method ORDER BY s.payment_method`, params)).rows.map(row => ({ ...row, total: Number(row.total) }));
    const byDay = (await this.pool.query(`SELECT to_char(s.created_at AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS date,count(*)::int AS count,sum(s.total)::bigint AS total FROM sales s WHERE ${summaryWhere} GROUP BY date ORDER BY date`, params)).rows.map(row => ({ ...row, total: Number(row.total) }));
    const bySeller = (await this.pool.query(`SELECT s.seller_id AS "sellerId",s.seller_name AS name,count(*)::int AS count,sum(s.total)::bigint AS total FROM sales s WHERE ${summaryWhere} GROUP BY s.seller_id,s.seller_name ORDER BY name`, params)).rows.map(row => ({ ...row, total: Number(row.total) }));
    const pageParams = [...params,pageSize,(page - 1) * pageSize];
    const rows = (await this.pool.query(`SELECT s.id FROM sales s WHERE ${totalPredicate} ORDER BY s.created_at DESC,s.number DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, pageParams)).rows;
    const sales = [];
    for (const row of rows) sales.push(await this.loadSale(this.pool, row.id));
    const sellers = user.role === 'seller' ? [{ id: user.id, name: user.name || user.email }] : this.data.users.filter(candidate => candidate.role === 'seller' && candidate.active !== false && candidate.storeIds?.includes(store.id)).map(candidate => ({ id: candidate.id, name: candidate.name || candidate.email })).sort((a,b) => a.name.localeCompare(b.name,'es'));
    return { sales, total: count, page, pageSize, summary: { count: summaryRow.count, totalAmount: Number(summaryRow.total_amount), units: Number(summaryRow.units), byPaymentMethod, byDay, bySeller, voidedCount: voidedRow.count, voidedAmount: Number(voidedRow.amount) }, sellers };
  }
  async voidSale(store, saleId, actor, reason) {
    return this.exclusive(async () => {
      const client = await this.pool.connect(); let committed = false;
      try {
        await client.query('BEGIN');
        const sale = (await client.query('SELECT id,number,status FROM sales WHERE id=$1 AND store_id=$2 FOR UPDATE', [saleId,store.id])).rows[0];
        if (!sale) throw new SalesError(404, 'Venta no encontrada.');
        if (sale.status === 'voided') throw new SalesError(409, 'La venta ya está anulada.');
        const lines = (await client.query('SELECT product_id AS "productId",quantity,inventory_deducted AS "inventoryDeducted" FROM sale_items WHERE sale_id=$1 ORDER BY product_id', [saleId])).rows;
        const quantities = new Map(); for (const item of lines) if (item.inventoryDeducted) quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
        const productIds = [...quantities.keys()].sort(); const currentRows = productIds.length ? (await client.query('SELECT id,stock,track_inventory AS "trackInventory" FROM products WHERE store_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [store.id,productIds])).rows : [];
        const products = new Map(currentRows.map(product => [product.id,product])); const movements = [];
        for (const productId of productIds) {
          const product = products.get(productId); if (!product || !product.trackInventory) continue;
          const quantity = quantities.get(productId); const stockAfter = (Number(product.stock) || 0) + quantity;
          const updated = (await client.query('UPDATE products SET stock=$1,updated_at=now() WHERE id=$2 RETURNING updated_at AS "updatedAt"', [stockAfter,productId])).rows[0];
          const movement = (await client.query("INSERT INTO inventory_movements(store_id,product_id,type,quantity,stock_after,note,reference,created_by) VALUES($1,$2,'return',$3,$4,$5,$6,$7) RETURNING id,created_at AS \"createdAt\"", [store.id,productId,quantity,stockAfter,`Anulación ${sale.number}`,sale.number,actor.id])).rows[0];
          movements.push({ productId,stockAfter,updatedAt:updated.updatedAt,quantity,movementId:movement.id,createdAt:movement.createdAt });
        }
        await client.query('UPDATE sales SET status=\'voided\',voided_at=now(),voided_by_id=$1,voided_by_name=$2,void_reason=$3 WHERE id=$4', [actor.id,actor.name || actor.email || 'Administrador',reason,saleId]);
        const result = await this.loadSale(client,saleId);
        await client.query('COMMIT'); committed = true;
        for (const change of movements) {
          const product = this.data.products.find(candidate => candidate.id === change.productId && candidate.storeId === store.id); if (product) Object.assign(product,{stock:change.stockAfter,updatedAt:change.updatedAt});
          (this.data.inventoryMovements ||= []).unshift({ id:change.movementId,storeId:store.id,productId:change.productId,type:'return',quantity:change.quantity,stockAfter:change.stockAfter,note:`Anulación ${sale.number}`,reference:sale.number,createdBy:actor.id,createdAt:change.createdAt });
        }
        return result;
      } catch (error) { if (!committed) await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    });
  }
  async setProductStock(storeId, productId, stock, expectedStock, createdBy) {
    return this.exclusive(async () => {
      const client = await this.pool.connect(); let committed = false;
      try {
        await client.query('BEGIN');
        const current = (await client.query('SELECT id,store_id AS "storeId",stock,track_inventory AS "trackInventory" FROM products WHERE id=$1 AND store_id=$2 FOR UPDATE', [productId, storeId])).rows[0];
        if (!current) { const error = new Error('Registro no encontrado.'); error.status = 404; throw error; }
        const actual = current.stock;
        if (expectedStock !== undefined && expectedStock !== actual) { const error = new Error('El stock cambió desde la última lectura.'); error.status = 409; error.stock = actual; throw error; }
        if (stock === null) {
          const updated = (await client.query('UPDATE products SET stock=NULL,track_inventory=false,updated_at=now() WHERE id=$1 RETURNING updated_at AS "updatedAt"', [productId])).rows[0];
          await client.query('COMMIT'); committed = true;
          const product = this.data.products.find(item => item.id === productId && item.storeId === storeId); if (product) Object.assign(product, { stock: null, trackInventory: false, updatedAt: updated.updatedAt });
        } else {
          const before = actual ?? 0; const quantity = stock - before; const type = current.trackInventory ? 'adjustment' : 'initial';
          const updated = (await client.query('UPDATE products SET stock=$1,track_inventory=true,updated_at=now() WHERE id=$2 RETURNING updated_at AS "updatedAt"', [stock, productId])).rows[0];
          const movement = (await client.query('INSERT INTO inventory_movements(store_id,product_id,type,quantity,stock_after,note,reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,created_at AS "createdAt"', [storeId,productId,type,quantity,stock,'Ajuste rápido desde grilla','',createdBy])).rows[0];
          await client.query('COMMIT'); committed = true;
          const product = this.data.products.find(item => item.id === productId && item.storeId === storeId); if (product) Object.assign(product, { stock, trackInventory: true, updatedAt: updated.updatedAt });
          (this.data.inventoryMovements ||= []).unshift({ id: movement.id, storeId, productId, type, quantity, stockAfter: stock, note: 'Ajuste rápido desde grilla', reference: '', createdBy, createdAt: movement.createdAt });
        }
        const product = this.data.products.find(item => item.id === productId && item.storeId === storeId);
        return product;
      } catch (error) { if (!committed) await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    });
  }
  async close() { await this.pool.end(); }
}
