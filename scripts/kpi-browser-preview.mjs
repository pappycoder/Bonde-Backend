/** Local acceptance harness. No hosted auth or provider calls; never imported by the application. */
import 'dotenv/config';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ValidationPipe, UnauthorizedException } from '@nestjs/common';
import { AppModule } from '../dist/app.module.js';
import { JwksService } from '../dist/modules/auth/services/jwks.service.js';
import { PrismaService } from '../dist/prisma/prisma.service.js';
const url=process.env.TEST_DATABASE_URL;
if(!url||new URL(url).hostname!=='127.0.0.1'||new URL(url).pathname!=='/bonde_kpi_browser') throw new Error('Use only the isolated local bonde_kpi_browser database');
Object.assign(process.env,{DATABASE_URL:url,DIRECT_URL:url,NODE_ENV:'test',OPENAI_API_KEY:'',BRAVE_SEARCH_API_KEY:'',BONDE_PAYMENTS_ENABLED:'false',REDIS_URL:'redis://127.0.0.1:6379/8'});
const savedSession=existsSync('/tmp/bonde-kpi-browser-session.json')?JSON.parse(readFileSync('/tmp/bonde-kpi-browser-session.json','utf8')):null;
const admin=savedSession?.user.id??randomUUID(),customer=randomUUID(),token=savedSession?.accessToken??randomBytes(24).toString('hex');
const principal={userId:admin,email:`${admin}@example.test`,phone:null,role:'ADMIN',sessionId:randomUUID(),appMetadata:{role:'ADMIN'},userMetadata:{full_name:'KPI Test Admin'}};
const fixture=await Test.createTestingModule({imports:[AppModule]}).overrideProvider(JwksService).useValue({verify:async value=>{if(value!==token) throw new UnauthorizedException();return principal;}}).compile();
const app=fixture.createNestApplication({logger:false});app.setGlobalPrefix('api');app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true,transformOptions:{enableImplicitConversion:true}}));
await app.init();
const prisma=app.get(PrismaService);
await prisma.profile.updateMany({data:{isTestAccount:true}});
await prisma.profile.upsert({where:{id:admin},create:{id:admin,email:principal.email,fullName:'KPI Test Admin',emailVerified:true,isTestAccount:true},update:{deletedAt:null,isTestAccount:true}});
await prisma.authSession.create({data:{id:randomUUID(),sessionId:principal.sessionId,userId:admin,expiresAt:new Date(Date.now()+3600000)}});
const account=randomUUID(),wallet=randomUUID();
await prisma.profile.create({data:{id:customer,email:`${customer}@example.test`,fullName:'KPI Fixture Customer',emailVerified:true,cardPlan:'PREMIUM',cardPlanExpiresAt:new Date(Date.now()+30*86400000)}});
await prisma.account.create({data:{id:account,userId:customer,accountNumber:String(Math.floor(1000000000+Math.random()*9000000000))}});
await prisma.wallet.create({data:{id:wallet,accountId:account}});
for(let i=0;i<10;i++) await prisma.transaction.create({data:{id:randomUUID(),userId:customer,walletId:wallet,type:'PAYMENT',status:'SUCCESS',amount:'20000',metadata:{live:true}}});
for(let i=0;i<3;i++) await prisma.transaction.create({data:{id:randomUUID(),userId:customer,walletId:wallet,type:'PAYMENT',status:'FAIL',amount:'5000',metadata:{live:true}}});
await prisma.billingOrder.create({data:{id:randomUUID(),userId:customer,idempotencyKey:randomUUID(),kind:'PREMIUM',productId:'premium-monthly',amount:'6000',credits:100,status:'SUCCESS',paymentMethod:'WALLET',paidAt:new Date(),periodEnd:new Date(Date.now()+30*86400000)}});
// This isolated fixture is the complete known dataset for the last 30 days.
await prisma.kpiCoverage.update({where:{id:'history'},data:{startedAt:new Date(Date.now()-31*86400000)}});
const flagServer=createServer(async(request,response)=>{
  if(request.headers.authorization!==`Bearer ${token}`){response.writeHead(401);return response.end();}
  try {
    let body='';for await(const chunk of request){body+=chunk;if(body.length>256)throw new Error('Too large');}
    const flags=JSON.parse(body);
    if(typeof flags.showAiUsage!=='boolean'||typeof flags.showFinancialEfficiency!=='boolean')throw new Error('Invalid flags');
    app.get(ConfigService).set('kpi',flags);response.setHeader('content-type','application/json');response.end(JSON.stringify(flags));
  }catch{response.writeHead(400);response.end();}
});
await new Promise(resolve=>flagServer.listen(4313,'127.0.0.1',resolve));
app.get(ConfigService).set('kpi',{showAiUsage:process.env.BONDE_KPI_SHOW_AI_USAGE==='true',showFinancialEfficiency:process.env.BONDE_KPI_SHOW_FINANCIAL_EFFICIENCY==='true'});
await app.listen(4311,'127.0.0.1');
writeFileSync('/tmp/bonde-kpi-browser-session.json',JSON.stringify({accessToken:token,refreshToken:'local-fixture-only',expiresIn:3600,user:{id:admin,email:principal.email,phone:null},remember:false,issuedAt:Date.now()}),{mode:0o600});
console.log('Local KPI acceptance API ready on 4311');
let stopping=false;
async function stop(){if(stopping)return;stopping=true;await prisma.authSession.updateMany({where:{userId:admin},data:{revokedAt:new Date()}});await prisma.profile.update({where:{id:admin},data:{deletedAt:new Date()}});flagServer.close();await app.close();process.exit(0);}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
