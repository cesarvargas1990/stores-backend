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

## Ajuste rápido de stock desde el panel

`PATCH /storeadmin/api/products/:id/stock?storeId=UUID` requiere la misma sesión administrativa y permiso sobre la tienda que el resto de la API de administración; CORS permite `PATCH` y credenciales.

```json
{ "stock": 12, "expectedStock": 9 }
```

`stock` es obligatorio y debe ser un entero entre 0 y 1000000 o `null`. `expectedStock` es opcional y debe ser entero o `null`; si no coincide con el valor actual, responde `409 { "error": "...", "stock": actual }` sin cambios. Un entero activa `trackInventory` y registra un movimiento `initial` (si antes no se controlaba inventario) o `adjustment`; la cantidad es el nuevo stock menos el anterior, tomando `null` como cero. `null` desactiva el control y limpia el stock sin registrar movimiento. La respuesta `200` es el producto completo, en el mismo formato que `PATCH /storeadmin/api/products/:id`.

El JSON fallback serializa todas las escrituras y usa un único archivo temporal por operación. PostgreSQL serializa `save`, pedidos y ajustes de stock en una cola del proceso; cada pedido bloquea productos en orden de ID estable, agrega cantidades repetidas y actualiza el cache en memoria tras confirmar la transacción, sin hacer `reload` posterior.

El cuerpo HTTP tiene un máximo de 8 MiB. El pedido público acepta hasta 99 unidades por producto y se limita a 60 solicitudes por minuto por IP cuando la IP puede identificarse. Se usa `X-Real-IP` o el último valor de `X-Forwarded-For` solo si la conexión viene del proxy local; las conexiones loopback sin IP reenviada no comparten una cuota que pueda bloquear a todos los clientes. Para aplicar cuota individual detrás de Nginx, configura `proxy_set_header X-Real-IP $remote_addr;`. El origen CORS del storefront permite el dominio configurado y su variante con `www`, con mismo protocolo/puerto; otros orígenes no se aceptan en endpoints públicos.

## Verificación local PostgreSQL

Verificación realizada en una instancia aislada `postgres:16-alpine`: se creó la base desde `git show f757854:db/schema.sql`, se insertaron tienda/categoría/producto existentes y luego se aplicó `npm run db:migrate`. Se levantó el servidor contra esa base y se comprobó el default migrado (`visibleInStore=true`, `trackInventory=false`), el ajuste con control optimista, dos pedidos simultáneos sobre la última unidad (uno `200`, uno `409`), un pedido concurrente con `PATCH` de precio (ambos `200`, precio preservado y stock descontado), conflicto `expectedStock` (`409`) y preflight CORS desde `https://www.importacionesebc.store` (`204`). La instancia local se detuvo después de la prueba.
