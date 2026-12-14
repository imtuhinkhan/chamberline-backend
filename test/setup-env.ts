// e2e tests run against a separate database: create it once with
//   sudo -u postgres DB_NAME=chamberline_test bash scripts/setup-local-db.sh
const db = process.env.TEST_DB_NAME ?? 'chamberline_test';
const host = process.env.TEST_DB_HOST ?? 'localhost:5432';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL_OWNER = `postgres://chamberline_owner:owner_pass@${host}/${db}`;
process.env.DATABASE_URL_APP = `postgres://chamberline_app:app_pass@${host}/${db}`;
process.env.DATABASE_URL_SYSTEM = `postgres://chamberline_system:system_pass@${host}/${db}`;
process.env.REDIS_URL = '';
process.env.JWT_ACCESS_SECRET = 'test-access';
process.env.JWT_REFRESH_SECRET = 'test-refresh';
process.env.OTP_SECRET = 'test-otp';
process.env.OTP_DEV_ECHO = 'true';
process.env.PUBLIC_WEB_URL = 'http://localhost:3000';
process.env.CLINICAL_DATA_KEY = Buffer.alloc(32, 7).toString('base64');
