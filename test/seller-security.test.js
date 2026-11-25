import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { seed } from '../src/seed.js';
import { hashPassword } from '../src/security.js';
import { id, now } from '../src/store.js';

test('seller session can use POS routes and is denied across existing admin routes', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'seller-security-')); const dataDir=path.join(directory,'data');
  const initial=seed(); const store=initial.stores[0]; const master=initial.users.find(user=>user.role==='master'); master.passwordHash=hashPassword('master-test-pass'); const seller={id:id(),email:'caja.usuario',passwordHash:hashPassword('prueba-12345'),name:'Caja Uno',active:true,role:'seller',storeIds:[store.id],createdAt:now(),updatedAt:now()}; initial.users.push(seller);
  await fs.mkdir(dataDir,{recursive:true}); await fs.writeFile(path.join(dataDir,'store.json'),JSON.stringify(initial));
  const probe=net.createServer(); await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve)); const port=probe.address().port; await new Promise(resolve=>probe.close(resolve));
  const child=spawn(process.execPath,['src/server.js'],{cwd:process.cwd(),env:{...process.env,DATABASE_URL:'',NODE_ENV:'development',PORT:String(port),DATA_DIR:dataDir,UPLOAD_DIR:path.join(directory,'uploads')},stdio:['ignore','pipe','pipe']});
  let logs=''; child.stdout.on('data',chunk=>logs+=chunk); child.stderr.on('data',chunk=>logs+=chunk);
  t.after(async()=>{child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));await fs.rm(directory,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${port}/storeadmin/api`; let ready=false;
  for(let i=0;i<80;i++){try{await fetch(`${base}/session`);ready=true;break;}catch{await new Promise(resolve=>setTimeout(resolve,100));}}
  assert.equal(ready,true,logs);
  const login=await fetch(`${base}/session`,{method:'POST',headers:{origin:'http://localhost:5173','content-type':'application/json'},body:JSON.stringify({email:'caja.usuario',password:'prueba-12345'})});
  assert.equal(login.status,200); assert.equal(login.headers.get('access-control-allow-origin'),'http://localhost:5173');
  const sessionData=await login.json(); assert.equal(sessionData.user.role,'seller'); assert.deepEqual(sessionData.user.storeIds,[store.id]); assert.equal('apiKey' in sessionData.user,false);
  const cookie=login.headers.get('set-cookie').split(';')[0]; const request=(route,options={})=>fetch(`${base}${route}`,{...options,headers:{cookie,...options.headers}});
  const products=await request(`/sales/products?storeId=${store.slug}`); assert.equal(products.status,200); assert.ok(Array.isArray(await products.json()));
  const customerResponse=await request(`/customers?storeId=${store.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'José Álvarez',documentType:'CC',document:'1.234-567',phone:'300 555-0123'})});
  assert.equal(customerResponse.status,201);const savedCustomer=(await customerResponse.json()).customer;
  assert.equal((await request(`/customers?storeId=${store.id}&q=jose%20alvarez`)).status,200);
  const customerSearch=await request(`/customers?storeId=${store.id}&q=1234567`);assert.equal((await customerSearch.json()).total,1);
  const customerDuplicate=await request(`/customers?storeId=${store.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Duplicado',document:'123 4567'})});assert.equal(customerDuplicate.status,409);
  assert.equal((await request(`/customers?storeId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`)).status,404);
  const productId=initial.products[0].id;
  const saleResponse=await request(`/sales?storeId=${store.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({clientRequestId:'50000000-0000-4000-8000-000000000021',customerId:savedCustomer.id,items:[{productId,quantity:1,unitPrice:15000}],paymentMethod:'cash',amountReceived:15000})});
  assert.equal(saleResponse.status,201);const savedSale=(await saleResponse.json()).sale;assert.deepEqual(savedSale.customer,{id:savedCustomer.id,name:'José Álvarez',document:'1.234-567',phone:'300 555-0123'});
  const publicCatalog=await fetch(`${base}/public/catalog?key=${encodeURIComponent(store.apiKey)}`,{headers:{origin:store.origin}});assert.equal(publicCatalog.status,200);assert.equal('customers' in await publicCatalog.json(),false);
  const sales=await request(`/sales?storeId=${store.id}`); assert.equal(sales.status,200);
  const forbidden=[
    ['/stores',{}],['/products?storeId='+store.id,{}],['/settings?storeId='+store.id,{}],['/sellers?storeId='+store.id,{}],
    ['/users?storeId='+store.id,{}],['/uploads',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}],
    ['/products',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}],
  ];
  for(const [route,options] of forbidden)assert.equal((await request(route,options)).status,403,route);
  const adminHtml=await fetch(`http://127.0.0.1:${port}/storeadmin/`,{headers:{cookie}}); assert.equal(adminHtml.status,403);
  const getSession=await request('/session'); assert.equal(getSession.status,200); assert.equal('apiKey' in await getSession.json(),false);
  const adminLogin=await fetch(`${base}/session`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:master.email,password:'master-test-pass'})}); assert.equal(adminLogin.status,200); const adminCookie=adminLogin.headers.get('set-cookie').split(';')[0]; const adminRequest=(route,options={})=>fetch(`${base}${route}`,{...options,headers:{cookie:adminCookie,...options.headers}});
  const createSeller=await adminRequest(`/sellers?storeId=${store.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Caja Dos',username:'caja.dos',password:'vendedor-pass'})}); assert.equal(createSeller.status,201); const createdSeller=await createSeller.json();
  const duplicate=await adminRequest(`/sellers?storeId=${store.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Duplicado',username:'caja.dos',password:'vendedor-pass'})}); assert.equal(duplicate.status,409);
  const newLogin=await fetch(`${base}/session`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'caja.dos',password:'vendedor-pass'})}); assert.equal(newLogin.status,200); const newCookie=newLogin.headers.get('set-cookie').split(';')[0];
  const changePassword=await adminRequest(`/sellers/${createdSeller.id}?storeId=${store.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({password:'vendedor-pass-new'})}); assert.equal(changePassword.status,200);
  const staleSession=await fetch(`${base}/session`,{headers:{cookie:newCookie}}); assert.equal(staleSession.status,401);
  const userCreate=await adminRequest(`/users?storeId=${store.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'attacker',role:'master'})}); assert.equal(userCreate.status,403);
  const reuseSeller=await fetch(`http://127.0.0.1:${port}/storeadmin/stores`,{method:'POST',headers:{cookie:adminCookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({name:'Nueva tienda',slug:'nueva-tienda',origin:'https://nueva-tienda.invalid',adminEmail:seller.email,adminPassword:'vendedor-pass'})}); assert.equal(reuseSeller.status,409);
  const disable=await adminRequest(`/sellers/${seller.id}?storeId=${store.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({active:false})}); assert.equal(disable.status,200);
  const invalidated=await request('/session'); assert.equal(invalidated.status,401);
  assert.ok(createdSeller.id);
});
