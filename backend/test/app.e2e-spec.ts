import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';

describe('ServiceOps Enterprise ITSM API (Supertest E2E + OWASP Security)', () => {
  let app: INestApplication;
  let empToken: string;
  let adminToken: string;
  const createdTicketIds: string[] = [];

  beforeAll(async () => {
    process.env.REDIS_ENABLED = 'false';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
    app.use(cookieParser('test-cookie-secret'));
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );

    await app.init();

    const testEmpEmail = `test.employee.${Date.now()}@serviceops.local`;

    // Register test employee account
    const registration = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: testEmpEmail,
        password: 'Password@123',
        firstName: 'Test',
        lastName: 'Employee',
        department: 'Operations',
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: testEmpEmail, password: 'Password@123' })
      .expect(401);

    const adminEmail = process.env.ADMIN_EMAIL;
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminEmail || !adminPassword) throw new Error('CI administrator fixture variables are required');

    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: adminEmail, password: adminPassword })
      .expect(200);
    adminToken = adminLogin.body.data.accessToken;

    await request(app.getHttpServer())
      .patch(`/api/v1/users/${registration.body.data.id}/status`)
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ status: 'ACTIVE' })
      .expect(200);

    const empLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: testEmpEmail, password: 'Password@123' })
      .expect(200);
    empToken = empLogin.body.data.accessToken;
  });

  afterAll(async () => {
    try {
      const prisma = app.get(PrismaService);
      if (createdTicketIds.length > 0) {
        await prisma.ticket.deleteMany({ where: { id: { in: createdTicketIds } } });
      }
      await prisma.user.deleteMany({ where: { email: { not: process.env.ADMIN_EMAIL } } });
    } catch {}
    await app.close();
  });

  it('GET /api/v1/health, /liveness, /readiness & /metrics expose live DB readiness, Prometheus telemetry & Helmet headers', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body.status).toBe('UP');
    expect(res.body.components?.database?.status).toBe('healthy');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();

    const liveRes = await request(app.getHttpServer()).get('/api/v1/health/liveness').expect(200);
    expect(liveRes.body.status).toBe('OK');

    const readyRes = await request(app.getHttpServer()).get('/api/v1/health/readiness').expect(200);
    expect(readyRes.body.status).toBe('READY');

    const metricsRes = await request(app.getHttpServer()).get('/metrics').expect(200);
    expect(metricsRes.text).toContain('serviceops_up 1');
    expect(metricsRes.text).toContain('serviceops_tickets_total');
  });

  it('enforces unauthenticated 401 and employee RBAC 403 boundaries', async () => {
    await request(app.getHttpServer()).get('/api/v1/tickets').expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/reports/summary')
      .set('Authorization', `Bearer ${empToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/v1/audit')
      .set('Authorization', `Bearer ${empToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${empToken}`)
      .expect(403);
  });

  it('rejects mass-assignment / role injection via ValidationPipe on self-registration (BR-001)', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: 'evil.e2e@serviceops.local',
        password: 'Password@123',
        firstName: 'Evil',
        lastName: 'User',
        role: 'SYSTEM_ADMINISTRATOR',
      })
      .expect(400);
  });

  it('serves authenticated Knowledge Base, Notifications, Reports & Audit Chain', async () => {
    const kbRes = await request(app.getHttpServer())
      .get('/api/v1/knowledge')
      .set('Authorization', `Bearer ${empToken}`)
      .expect(200);
    expect(kbRes.body.data.every((a: any) => a.status === 'PUBLISHED')).toBe(true);

    const notifRes = await request(app.getHttpServer())
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${empToken}`)
      .expect(200);
    expect(typeof notifRes.body.data.unreadCount).toBe('number');

    await request(app.getHttpServer())
      .get('/api/v1/reports/summary?range=7d')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const auditVerify = await request(app.getHttpServer())
      .get('/api/v1/audit/verify')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(auditVerify.body.data.intact).toBe(true);
  });

  it('executes full ticket lifecycle, PENDING_CUSTOMER SLA pause/auto-resume, and public logout', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/tickets')
      .set('Authorization', `Bearer ${empToken}`)
      .send({
        title: 'E2E Laptop Dock Verification',
        description: 'Testing full end-to-end SLA pause and automatic resume upon requester reply.',
        categoryCode: 'HW',
        urgency: 'HIGH',
        impact: 'USER',
      })
      .expect(201);

    const ticket = createRes.body.data;
    createdTicketIds.push(ticket.id);
    expect(ticket.ticketNumber).toMatch(/^TKT-\d+$/);

    // Staff marks PENDING_CUSTOMER -> SLA pauses
    await request(app.getHttpServer())
      .patch(`/api/v1/tickets/${ticket.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'PENDING_CUSTOMER' })
      .expect(200);

    // Requester posts PUBLIC comment -> SLA resumes automatically and transitions to IN_PROGRESS
    await request(app.getHttpServer())
      .post(`/api/v1/tickets/${ticket.id}/comments`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ content: 'Provided serial number details as requested.' })
      .expect(201);

    const afterReply = await request(app.getHttpServer())
      .get(`/api/v1/tickets/${ticket.id}`)
      .set('Authorization', `Bearer ${empToken}`)
      .expect(200);
    expect(afterReply.body.data.status).toBe('IN_PROGRESS');

    // Staff resolves -> requester confirms CLOSED -> terminal immutability enforced
    await request(app.getHttpServer())
      .patch(`/api/v1/tickets/${ticket.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'RESOLVED', resolutionSummary: 'Firmware updated and verified.' })
      .expect(200);

    await request(app.getHttpServer())
      .patch(`/api/v1/tickets/${ticket.id}/status`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ status: 'CLOSED' })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/tickets/${ticket.id}/comments`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ content: 'Should fail on closed ticket' })
      .expect(400);

    // Public logout works even without Authorization Bearer header
    await request(app.getHttpServer()).post('/api/v1/auth/logout').send({}).expect(200);
  });
});
