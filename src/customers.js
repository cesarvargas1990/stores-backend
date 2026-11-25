import crypto from 'node:crypto';
import { SalesError } from './sales-error.js';

export const DOCUMENT_TYPES = new Set(['CC', 'NIT', 'CE', 'PA', 'TI', '']);

export function normalizeDocument(value) {
  return String(value || '').trim().toLocaleLowerCase('es').replace(/[.\s-]/gu, '');
}

export function normalizeCustomerSearch(value) {
  return String(value || '').toLocaleLowerCase('es').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export function customerMatches(customer,q) {
  const nameQuery=normalizeCustomerSearch(q);
  const numberQuery=normalizeDocument(q);
  return normalizeCustomerSearch(customer.name).includes(nameQuery)
    || (!!numberQuery && normalizeDocument(customer.document).includes(numberQuery))
    || (!!numberQuery && normalizeDocument(customer.phone).includes(numberQuery));
}

export function normalizedCustomerInput(input, partial = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SalesError(400, 'El cuerpo del cliente debe ser un objeto.');
  const output = {};
  const fields = ['name', 'documentType', 'document', 'phone', 'email', 'address', 'notes'];
  if (Object.keys(input).some(key => !fields.includes(key))) throw new SalesError(400, 'Hay campos de cliente no permitidos.');
  for (const field of fields) {
    if (partial && input[field] === undefined) continue;
    let value = String(input[field] ?? '').trim();
    const max = { name: 120, documentType: 3, document: 40, phone: 40, email: 160, address: 200, notes: 500 }[field];
    if (field === 'name' && (!value || value.length > max)) throw new SalesError(400, 'name es obligatorio (1 a 120 caracteres).');
    if (field !== 'name' && value.length > max) throw new SalesError(400, `${field} supera el máximo de ${max} caracteres.`);
    if (field === 'documentType') value = value.toUpperCase();
    if (field === 'documentType' && !DOCUMENT_TYPES.has(value)) throw new SalesError(400, 'documentType inválido.');
    if (field === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new SalesError(400, 'email no tiene un formato válido.');
    output[field] = value;
  }
  return output;
}

export function customerView(customer) {
  return { id: customer.id, name: customer.name, documentType: customer.documentType || '', document: customer.document || '', phone: customer.phone || '', email: customer.email || '', address: customer.address || '', notes: customer.notes || '', createdAt: customer.createdAt, updatedAt: customer.updatedAt };
}

function findDuplicate(data, storeId, document, exceptId = null) {
  const normalized = normalizeDocument(document);
  return normalized && data.customers.find(customer => customer.storeId === storeId && customer.id !== exceptId && normalizeDocument(customer.document) === normalized);
}

export function listJsonCustomers(data, storeId, query = {}) {
  const page = Math.max(1, Math.floor(Number(query.page) || 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(Number(query.pageSize) || 20)));
  const q = normalizeCustomerSearch(query.q);
  const matches = (data.customers || []).filter(customer => customer.storeId === storeId && (!q || customerMatches(customer,query.q)));
  matches.sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id.localeCompare(b.id));
  return { customers: matches.slice((page - 1) * pageSize, page * pageSize).map(customerView), total: matches.length, page, pageSize };
}

export function createJsonCustomer(data, storeId, input, timestamp = new Date().toISOString()) {
  const normalized = normalizedCustomerInput(input);
  const duplicate = findDuplicate(data, storeId, normalized.document);
  if (duplicate) throw new SalesError(409, 'Ya existe un cliente con ese documento.', { customer: customerView(duplicate) });
  const customer = { id: crypto.randomUUID(), storeId, ...normalized, createdAt: timestamp, updatedAt: timestamp };
  (data.customers ||= []).push(customer);
  return customer;
}

export function patchJsonCustomer(data, storeId, customerId, input, timestamp = new Date().toISOString()) {
  const customer = (data.customers || []).find(item => item.id === customerId && item.storeId === storeId);
  if (!customer) throw new SalesError(404, 'Cliente no encontrado.');
  const normalized = normalizedCustomerInput(input, true);
  if (!Object.keys(normalized).length) throw new SalesError(400, 'Envía al menos un campo para actualizar.');
  const duplicate = findDuplicate(data, storeId, normalized.document ?? customer.document, customer.id);
  if (duplicate) throw new SalesError(409, 'Ya existe un cliente con ese documento.', { customer: customerView(duplicate) });
  Object.assign(customer, normalized, { updatedAt: timestamp });
  return customer;
}

export function customerSaleSnapshot(data, storeId, customerId) {
  if (!customerId) return null;
  const customer = (data.customers || []).find(item => item.id === customerId && item.storeId === storeId);
  if (!customer) throw new SalesError(404, 'Cliente no encontrado.');
  return { id: customer.id, name: customer.name, document: customer.document || '', phone: customer.phone || '' };
}

export function duplicateCustomerError(error) { return error?.code === '23505' && String(error.constraint || '').includes('customers_store_document'); }

