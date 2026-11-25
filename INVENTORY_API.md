# Contrato de catálogo e inventario

Diferencias respecto a la propuesta: `storeSlug` (o `storeId`) identifica la tienda y se exige `x-store-api-key`, salvo solicitudes desde el origen configurado de la tienda. Los errores de producto no disponible usan HTTP 404; el stock insuficiente usa 409. La respuesta exitosa incluye `orderId` y `reference` (ambos con la referencia recibida o generada). No se crea una tabla de pedidos; la referencia queda en `inventory_movements` para los productos con inventario controlado. Para productos sin control no se crea movimiento.

## Catálogo público

`GET /storeadmin/api/public/catalog` mantiene `store`, `settings`, `categories`, `brands`, `products` y `featuredProducts`. Los productos públicos requieren `active=true`, `available=true` y `visibleInStore=true` (los registros JSON antiguos sin el campo se consideran visibles). Cada producto conserva sus campos existentes e incorpora:

- `visibleInStore`: booleano.
- `trackInventory`: booleano; valor predeterminado `false`.
- `stock`: entero o `null`.
- `inStock`: `true` si no se controla inventario, de lo contrario `stock > 0`.

## Crear pedido y descontar inventario

`POST /storeadmin/api/public/orders` acepta JSON y el encabezado `x-store-api-key`. La clave puede omitirse si `Origin` coincide con el origen configurado para la tienda. También se permite `storeSlug` o `storeId` en el cuerpo.

```json
{
  "storeSlug": "importaciones-ebc",
  "items": [{ "productId": "UUID", "quantity": 2 }],
  "customer": { "name": "Ana", "phone": "3001234567" },
  "reference": "web-orden-1001"
}
```

`items` no puede estar vacío; cada cantidad es un entero de 1 a 99 y la suma por producto tampoco puede superar 99. El servidor valida el catálogo y comprueba todo el stock antes de descontar. PostgreSQL bloquea las filas afectadas con `FOR UPDATE` dentro de una transacción.

Respuesta `200`:

```json
{
  "orderId": "web-orden-1001",
  "reference": "web-orden-1001",
  "items": [{ "productId": "UUID", "quantity": 2, "stockAfter": 8 }]
}
```

Sin `reference`, el servidor genera un UUID. Para productos sin control, `stockAfter` conserva el valor existente (`null` si no hay stock definido).

Errores principales:

- `400`: JSON inválido o cantidades fuera de rango, `{ "error": "..." }`.
- `401`: clave API inválida.
- `404`: tienda o producto inexistente, inactivo, no disponible u oculto; para producto incluye `items: [{ "productId": "UUID", "available": 0 }]`.
- `409`: stock insuficiente, `{ "error": "Stock insuficiente.", "items": [{ "productId": "UUID", "available": 1 }] }`.

Ejemplo:

```sh
curl -X POST 'http://localhost:3030/storeadmin/api/public/orders' \
  -H 'content-type: application/json' \
  -H 'x-store-api-key: ebc-initial-key-change-me' \
  -d '{"storeSlug":"importaciones-ebc","items":[{"productId":"UUID","quantity":2}],"reference":"web-1001"}'
```

## Panel y migración

La sección `/storeadmin/inventory` usa el alcance de tiendas del usuario administrador existente. Permite registrar entradas con cantidad positiva, ajustes con cantidad negativa, nota e historial por producto. La migración se aplica al iniciar PostgreSQL mediante `db/schema.sql`, o puede ejecutarse con `npm run db:migrate`.

Para iniciar: configura `DATABASE_URL` y las variables de entorno habituales, ejecuta `npm install`, `npm run db:migrate` y `npm start`. En modo JSON, inicia con `npm start` sin `DATABASE_URL`; el archivo de datos no se modifica desde esta documentación.
