import fs from 'node:fs/promises';
import pg from 'pg';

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
    const users = await q('SELECT id,email,password_hash AS "passwordHash",role,created_at AS "createdAt" FROM users');
    const members = await q('SELECT store_id AS "storeId",user_id AS "userId" FROM store_members');
    for (const user of users) user.storeIds = members.filter(m => m.userId === user.id).map(m => m.storeId);
    for (const user of users) if (user.role === 'master') user.storeIds = ['*'];
    const categories = await q('SELECT id,store_id AS "storeId",name,description,image_url AS "imageUrl",active,sort_order AS "sortOrder",low_stock_threshold AS "lowStockThreshold",price_inquiry_message AS "priceInquiryMessage",created_at AS "createdAt",updated_at AS "updatedAt" FROM categories');
    const brands = await q('SELECT id,store_id AS "storeId",name,description,image_url AS "imageUrl",active,sort_order AS "sortOrder",created_at AS "createdAt",updated_at AS "updatedAt" FROM brands');
    const products = await q('SELECT id,store_id AS "storeId",name,description,details_html AS "detailsHtml",brand,category_id AS "categoryId",price,previous_price AS "previousPrice",image_url AS "imageUrl",gallery,active,available,featured,badge,sku,stock,low_stock_threshold AS "lowStockThreshold",price_inquiry_message AS "priceInquiryMessage",visible_in_store AS "visibleInStore",track_inventory AS "trackInventory",fallback,sort_order AS "sortOrder",created_at AS "createdAt",updated_at AS "updatedAt" FROM products');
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
  async saveSnapshot(data) {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); await client.query('TRUNCATE store_members, store_settings, products, brands, categories, stores, users CASCADE');
      for (const user of data.users) { await client.query('INSERT INTO users(id,email,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5)', [user.id,user.email,user.passwordHash,user.role,user.createdAt]); }
      for (const store of data.stores) { await client.query('INSERT INTO stores(id,name,slug,origin,api_key,active,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [store.id,store.name,store.slug,store.origin,store.apiKey,store.active,store.createdAt,store.updatedAt]); }
      for (const user of data.users) for (const storeId of user.storeIds || []) if (storeId !== '*') await client.query('INSERT INTO store_members(store_id,user_id) VALUES($1,$2)', [storeId,user.id]);
      for (const category of data.categories) await client.query('INSERT INTO categories(id,store_id,name,description,image_url,active,sort_order,low_stock_threshold,price_inquiry_message,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [category.id,category.storeId,category.name,category.description || '',category.imageUrl || '',category.active,category.sortOrder,category.lowStockThreshold ?? 0,category.priceInquiryMessage || '',category.createdAt,category.updatedAt]);
      for (const brand of data.brands || []) await client.query('INSERT INTO brands(id,store_id,name,description,image_url,active,sort_order,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [brand.id,brand.storeId,brand.name,brand.description || '',brand.imageUrl || '',brand.active,brand.sortOrder,brand.createdAt,brand.updatedAt]);
      for (const product of data.products) await client.query('INSERT INTO products(id,store_id,category_id,name,description,details_html,brand,price,previous_price,image_url,gallery,active,available,featured,badge,sku,stock,low_stock_threshold,price_inquiry_message,visible_in_store,track_inventory,fallback,sort_order,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)', [product.id,product.storeId,product.categoryId,product.name,product.description || '',product.detailsHtml || '',product.brand || '',product.price,product.previousPrice || null,product.imageUrl || '',JSON.stringify(product.gallery || []),product.active,product.available,product.featured,product.badge || '',product.sku || '',product.stock,product.lowStockThreshold ?? null,product.priceInquiryMessage || '',product.visibleInStore !== false,product.trackInventory === true,product.fallback || '🛍️',product.sortOrder,product.createdAt,product.updatedAt]);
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
