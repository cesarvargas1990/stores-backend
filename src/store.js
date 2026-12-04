import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();

export class JsonStore {
  constructor(file) { this.file = file; this.data = null; this.writeQueue = Promise.resolve(); }
  async init(seed) {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    let created = false;
    try { this.data = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch { this.data = seed(); created = true; }
    for (const category of this.data.categories || []) { category.lowStockThreshold ??= 0; category.priceInquiryMessage ??= ''; }
    for (const product of this.data.products || []) { product.lowStockThreshold ??= null; product.priceInquiryMessage ??= ''; }
    if (created) await this.save();
    return this.data;
  }
  async save() {
    return this.exclusive(() => this.persist());
  }
  async persist() { const temp = `${this.file}.tmp`; const snapshot = JSON.stringify(this.data, null, 2); await fs.writeFile(temp, snapshot); await fs.rename(temp, this.file); }
  async exclusive(fn) {
    const operation = this.writeQueue.then(fn);
    this.writeQueue = operation.catch(() => {});
    return operation;
  }
  async mutate(fn) { return this.exclusive(async () => { const result = await fn(this.data); await this.persist(); return result; }); }
  async setProductStock(storeId, productId, stock, expectedStock, createdBy) {
    return this.exclusive(async () => {
      const product = this.data.products.find(item => item.id === productId && item.storeId === storeId);
      if (!product) { const error = new Error('Registro no encontrado.'); error.status = 404; throw error; }
      const actual = product.stock ?? null;
      if (expectedStock !== undefined && expectedStock !== actual) { const error = new Error('El stock cambió desde la última lectura.'); error.status = 409; error.stock = actual; throw error; }
      const updatedAt = now();
      if (stock === null) Object.assign(product, { stock: null, trackInventory: false, updatedAt });
      else {
        const quantity = stock - (actual ?? 0); const type = product.trackInventory === true ? 'adjustment' : 'initial';
        Object.assign(product, { stock, trackInventory: true, updatedAt });
        (this.data.inventoryMovements ||= []).unshift({ id: id(), storeId, productId, type, quantity, stockAfter: stock, note: 'Ajuste rápido desde grilla', reference: '', createdBy, createdAt: updatedAt });
      }
      await this.persist(); return product;
    });
  }
}

export { id, now };
