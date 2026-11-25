# API de punto de venta

Base API: `/storeadmin/api`. Las rutas requieren cookie de sesión con `credentials: include`; iniciar sesión con `POST /session` (`{email,password}`; email acepta también el username del vendedor). La respuesta de sesión es `{user:{id,email,name,role,storeIds}}`. `storeId` acepta el identificador o slug de la tienda, por ejemplo `importaciones-ebc`. Los importes son enteros COP.

Roles: `seller` puede consultar productos y crear/listar sus propias ventas; `store_admin` y `master` pueden gestionar vendedores, consultar todas las ventas y anularlas. Las ventas conservan snapshots, por lo que el historial no depende de que siga existiendo el usuario o producto relacionado.

La API `/customers` también requiere sesión y permiso sobre la tienda; seller, store_admin y master autorizados pueden consultar y mantener clientes. No existe endpoint público de clientes ni los datos de cliente se agregan al catálogo público. En PostgreSQL las filas se consultan directamente y no se cargan al estado en memoria del servidor.

## Productos disponibles para caja

`GET /sales/products?storeId=importaciones-ebc` devuelve productos activos y disponibles, incluidos productos ocultos en la tienda web:

```json
[{"id":"uuid","name":"Producto","sku":"SKU-1","brand":"Marca","categoryId":"uuid","categoryName":"Categoría","price":25000,"imageUrl":"/uploads/producto.jpg","gallery":[],"trackInventory":true,"stock":4,"visibleInStore":false}]
```

## Crear venta

`POST /sales?storeId=importaciones-ebc`

```json
{
  "clientRequestId":"60000000-0000-4000-8000-000000000001",
  "customer":{"name":"Cliente","document":"CC-123","phone":"3001234567"},
  "items":[{"productId":"40000000-0000-4000-8000-000000000001","quantity":2,"unitPrice":24000}],
  "paymentMethod":"cash","amountReceived":50000,
  "paymentReference":"","notes":"Venta mostrador"
}
```

`clientRequestId` debe ser UUID y es idempotente por tienda: repetirlo devuelve la venta original con `200`, sin volver a descontar inventario. Una venta nueva devuelve `201 {"sale": ...}`. Las cantidades válidas son 1–999, precios enteros entre 0 y 1.000.000.000, nombre 1–120 caracteres y máximo 100 líneas. Métodos admitidos: `cash`, `card`, `transfer`, `nequi`, `daviplata`; en efectivo `amountReceived` debe ser entero y cubrir el total. En otros métodos se fijan `amountReceived=total` y `change=0`. El total se calcula en servidor.

`customer` conserva el modo libre actual (`{name,document?,phone?}`) y devuelve `{id:null,name,document,phone}`. Para una ficha guardada se envía `customer.customerId` (UUID; también se admite `customerId` en la raíz); el objeto `customer` puede omitirse, y el backend valida que la ficha pertenezca a la tienda y guarda una copia de su nombre, documento y teléfono en la venta. Si no existe o es de otra tienda, devuelve `404 {"error":"Cliente no encontrado."}` antes de guardar o descontar inventario. Editar después la ficha no modifica la copia histórica.

```json
{
  "sale":{
    "id":"uuid","number":"V-000001","createdAt":"2026-11-25T15:00:00.000Z",
    "seller":{"id":"uuid","name":"Vendedor"},
    "customer":{"name":"Cliente","document":"CC-123","phone":"3001234567"},
    "items":[{"productId":"uuid","name":"Producto","sku":"SKU-1","imageUrl":"/uploads/producto.jpg","quantity":2,"unitPrice":24000,"listPrice":25000,"subtotal":48000}],
    "total":48000,"paymentMethod":"cash","amountReceived":50000,"change":2000,
    "paymentReference":"","notes":"Venta mostrador","status":"completed",
    "voidedAt":null,"voidedBy":null,"voidReason":""
  }
}
```

Productos con inventario controlado se descuentan dentro de la misma transacción; sin control de inventario se venden sin límite. Falta de stock responde `409 {"error":"Stock insuficiente.","items":[{"productId":"uuid","available":1}]}` sin guardar la venta ni descontar. Producto inexistente/inactivo responde `404 {"error":"Hay productos inexistentes o inactivos.","items":[{"productId":"uuid"}]}`. Las validaciones responden `400 {"error":"..."}`; la sesión inválida responde `401`.

## Anular venta

`POST /sales/:id/void?storeId=importaciones-ebc`, solo `store_admin` y `master`:

```json
{"reason":"Devolución solicitada por el cliente"}
```

Éxito: `200 {"sale": ...}` con `status:"voided"`, `voidedAt` ISO, `voidedBy:{id,name}` y `voidReason`. Anular es transaccional y solo devuelve las cantidades descontadas al vender, si el producto todavía tiene control de inventario; cada devolución registra movimiento `return` con referencia al número de venta. Doble anulación responde `409 {"error":"La venta ya está anulada."}`; razón inválida responde `400`, venta inexistente `404`, seller `403`.

## Historial y resumen

`GET /sales?storeId=importaciones-ebc&from=2026-11-01&to=2026-11-25&paymentMethod=cash&sellerId=uuid&q=V-000001&page=1&pageSize=25&status=all`

Las fechas son inclusivas en `America/Bogota`; si se omiten ambas, se usa hoy en Bogotá. `status` acepta `all` (default), `completed` o `voided`. `q` busca número, nombre o documento de cliente. Seller siempre ve sus propias ventas y se ignora `sellerId`. `pageSize` tiene máximo 100. Respuesta: `{sales:[...],total,page,pageSize,summary,sellers}`. El total es el número de filas de la página filtrada. `summary` cubre todos los resultados filtrados por fecha, pago, vendedor y texto, antes de paginar y excluye las anuladas en sus totales normales; incluye `voidedCount` y `voidedAmount` aparte. Su forma es:

```json
{"summary":{"count":1,"totalAmount":48000,"units":2,"byPaymentMethod":[{"method":"cash","count":1,"total":48000}],"byDay":[{"date":"2026-11-25","count":1,"total":48000}],"bySeller":[{"sellerId":"uuid","name":"Vendedor","count":1,"total":48000}],"voidedCount":0,"voidedAmount":0},"sellers":[{"id":"uuid","name":"Vendedor"}]}
```

## Vendedores

Solo administradores de tienda y `master`:

- `GET /sellers?storeId=...` lista `{id,username,name,active,createdAt}`.
- `POST /sellers?storeId=...` recibe `{name,username,password}` y devuelve `201` con el vendedor. Username de 3–80 caracteres, minúsculas `[a-z0-9._@-]`, contraseña mínima 8; colisión responde `409`.
- `PATCH /sellers/:id?storeId=...` recibe opcionalmente `{name,password,active}` y devuelve el vendedor actualizado. Cambio de contraseña o desactivación invalida las sesiones previas.

## Clientes guardados

Todas las rutas requieren sesión y el acceso correspondiente a `storeId`; seller está permitido. Los datos quedan aislados por tienda.

- `GET /customers?storeId=...&q=...&page=1&pageSize=20` devuelve `{customers:[customer],total,page,pageSize}` en orden de nombre; `pageSize` máximo 50. `q` busca subcadenas en nombre, documento y teléfono sin distinguir mayúsculas ni tildes; en documento y teléfono ignora puntos, espacios y guiones.
- `POST /customers?storeId=...` recibe `{name,documentType?,document?,phone?,email?,address?,notes?}` y devuelve `201 {customer}`. Nombre obligatorio de 1–120 caracteres; tipos de documento aceptados: `CC`, `NIT`, `CE`, `PA`, `TI` o `''`; documento hasta 40, teléfono 40, correo 160, dirección 200 y notas 500 caracteres. El email, si no está vacío, debe tener formato válido.
- `PATCH /customers/:id?storeId=...` recibe campos parciales de la ficha y devuelve `200 {customer}`. No hay eliminación; ficha inexistente responde `404`.

Una ficha tiene `{id,name,documentType,document,phone,email,address,notes,createdAt,updatedAt}`. Un documento no vacío es único por tienda, comparado sin puntos, espacios, guiones ni diferencia de mayúsculas; documentos vacíos pueden repetirse. Colisión en creación o edición responde `409 {"error":"Ya existe un cliente con ese documento.","customer":<ficha existente>}`. PostgreSQL aplica un índice único parcial para mantener esta regla incluso ante escrituras concurrentes; tabla `customers` y `sales.customer_id` no tienen claves foráneas a tablas reconstruidas por el guardado administrativo.

Ejemplo de búsqueda y creación:

```sh
curl -b /tmp/pos-cookie "$API/customers?storeId=importaciones-ebc&q=jose%20alvarez"
curl -b /tmp/pos-cookie -H 'Content-Type: application/json' \
  -d '{"name":"José Álvarez","documentType":"CC","document":"1.234-567","phone":"300 555-0123"}' \
  "$API/customers?storeId=importaciones-ebc"
```

## Ejemplos curl

```sh
API=http://localhost:3000/storeadmin/api
curl -i -c /tmp/pos-cookie -H 'Content-Type: application/json' \
  -d '{"email":"caja.demo","password":"demo-pass-123"}' "$API/session"
curl -b /tmp/pos-cookie "$API/sales/products?storeId=importaciones-ebc"
curl -b /tmp/pos-cookie -H 'Content-Type: application/json' -d '{"clientRequestId":"60000000-0000-4000-8000-000000000001","customer":{"name":"Cliente"},"items":[{"productId":"40000000-0000-4000-8000-000000000001","quantity":1,"unitPrice":25000}],"paymentMethod":"cash","amountReceived":25000}' \
  "$API/sales?storeId=importaciones-ebc"
curl -b /tmp/pos-cookie "$API/sales?storeId=importaciones-ebc&status=all"
curl -b /tmp/pos-cookie -H 'Content-Type: application/json' -d '{"reason":"Devolución solicitada por el cliente"}' \
  "$API/sales/SALE_UUID/void?storeId=importaciones-ebc"
```

## Desarrollo local con JSON

Con Node instalado, sin `DATABASE_URL` y usando `DATA_DIR` temporal/local, el servidor usa el adaptador JSON. No configures el fallback de producción del frontend: define `VITE_STORE_ADMIN_API=http://localhost:3000/storeadmin/api` y `VITE_STORE_ID=importaciones-ebc` antes de levantar Vite. CORS de desarrollo admite `http://localhost:5173`.

```sh
DATA_DIR=/tmp/stores-pos-json NODE_ENV=development PORT=3000 \
  ADMIN_EMAIL=admin.local@example.test ADMIN_PASSWORD='admin-pass-123' npm start
```

`POST /session` crea el usuario master inicial desde `ADMIN_EMAIL` y `ADMIN_PASSWORD` si aún no existe ninguno. Para probar el POS cree un usuario de tienda con acceso a la tienda existente usando el panel admin (o `POST /sellers?storeId=importaciones-ebc` autenticado como master), y use username y contraseña para iniciar sesión. Para validar migración desde PostgreSQL, configure `DATABASE_URL` hacia una base local vacía o con esquema anterior y ejecute `npm run db:migrate` antes de iniciar el servidor; ventas y secuencias se guardan en tablas sin claves foráneas hacia las tablas que `save()` reconstruye.
