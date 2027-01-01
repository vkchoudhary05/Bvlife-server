import mysql from 'mysql2/promise';
import './env.js';

let pool: mysql.Pool | null = null;

export function isMysqlConfigured(): boolean {
  return !!(
    process.env.MYSQL_HOST &&
    process.env.MYSQL_USER &&
    process.env.MYSQL_DATABASE
  );
}

export function getMysqlConfig() {
  return {
    host: process.env.MYSQL_HOST,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    port: Number(process.env.MYSQL_PORT || 3306),
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  };
}

export async function initMysqlPool(): Promise<mysql.Pool | null> {
  if (!isMysqlConfigured()) {
    return null;
  }
  if (pool) {
    return pool;
  }

  const config = getMysqlConfig();
  console.log(`Connecting to MySQL database "${config.database}" at ${config.host}:${config.port}...`);
  try {
    pool = mysql.createPool(config);
    // Test the connection
    const conn = await pool.getConnection();
    console.log('Successfully connected to MySQL database!');
    conn.release();
    return pool;
  } catch (error) {
    console.error('Failed to establish connection to MySQL database:', error);
    pool = null;
    return null;
  }
}

export async function query(sql: string, params?: any[]): Promise<any> {
  const currentPool = await initMysqlPool();
  if (!currentPool) {
    throw new Error('MySQL is not initialized or configured.');
  }
  const [rows] = await currentPool.execute(sql, params);
  return rows;
}

let tablesReady = false;
let tablesInit: Promise<void> | null = null;

/**
 * Creates and upgrades tables once per process. It used to run on every
 * 5-second data refresh, re-issuing ALTER TABLE statements against live tables.
 */
export async function initTables(): Promise<void> {
  if (!isMysqlConfigured() || tablesReady) return;
  if (!tablesInit) {
    tablesInit = runInitTables().finally(() => { tablesInit = null; });
  }
  return tablesInit;
}

async function runInitTables(): Promise<void> {
  console.log('Initializing MySQL Database Tables (DDL)...');
  try {
    // 1. Users Table
    await query(`
      CREATE TABLE IF NOT EXISTS users (
        email VARCHAR(255) PRIMARY KEY,
        fullName VARCHAR(255) NOT NULL,
        role VARCHAR(50) NOT NULL,
        phone VARCHAR(50),
        addresses TEXT,
        password VARCHAR(255),
        membership MEDIUMTEXT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS membership_plans (
        tier VARCHAR(50) PRIMARY KEY,
        price DECIMAL(10,2) NOT NULL,
        originalPrice DECIMAL(10,2) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    try {
      const membershipColumn = await query("SHOW COLUMNS FROM users LIKE 'membership'");
      if (!membershipColumn || membershipColumn.length === 0) {
        await query("ALTER TABLE users ADD COLUMN membership MEDIUMTEXT AFTER password");
      }
    } catch (colErr) {
      console.warn("Failed to add users.membership column:", colErr);
    }

    // 2. Products Table
    await query(`
      CREATE TABLE IF NOT EXISTS products (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        sku VARCHAR(100) NOT NULL,
        price DECIMAL(10,2) NOT NULL,
        originalPrice DECIMAL(10,2) NOT NULL,
        stock INT NOT NULL,
        category VARCHAR(255) NOT NULL,
        categories TEXT,
        subcategory VARCHAR(255),
        brand VARCHAR(255) NOT NULL,
        description TEXT,
        mainImage MEDIUMTEXT,
        images MEDIUMTEXT,
        ingredients TEXT,
        benefits TEXT,
        dosage TEXT,
        usageInstructions TEXT,
        faqs TEXT,
        rating DECIMAL(3,2) NOT NULL,
        featured TINYINT(1) DEFAULT 0,
        bestSeller TINYINT(1) DEFAULT 0,
        lowStockAlertLimit INT NOT NULL,
        createdDate VARCHAR(50) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Product photos may be stored as Base64 data URLs. TEXT is limited to
    // 64KB, so widen existing installations as well as newly created tables.
    await query("ALTER TABLE products MODIFY COLUMN mainImage MEDIUMTEXT");
    await query("ALTER TABLE products MODIFY COLUMN images MEDIUMTEXT");
    try {
      const categoriesColumn = await query("SHOW COLUMNS FROM products LIKE 'categories'");
      if (!categoriesColumn || categoriesColumn.length === 0) {
        await query("ALTER TABLE products ADD COLUMN categories TEXT AFTER category");
      }
    } catch (colErr) {
      console.warn("Failed to add products.categories column:", colErr);
    }

    // 3. Orders Table
    await query(`
      CREATE TABLE IF NOT EXISTS orders (
        id VARCHAR(255) PRIMARY KEY,
        userEmail VARCHAR(255) NOT NULL,
        userName VARCHAR(255) NOT NULL,
        shippingAddress TEXT NOT NULL,
        items TEXT NOT NULL,
        subtotal DECIMAL(10,2) NOT NULL,
        tax DECIMAL(10,2) NOT NULL,
        shippingCharge DECIMAL(10,2) NOT NULL,
        discount DECIMAL(10,2) NOT NULL,
        finalTotal DECIMAL(10,2) NOT NULL,
        status VARCHAR(50) NOT NULL,
        paymentMethod VARCHAR(100) NOT NULL,
        paymentStatus VARCHAR(50) NOT NULL,
        orderDate VARCHAR(100) NOT NULL,
        trackingNumber VARCHAR(100),
        trackingUpdates TEXT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    try {
      const affiliateCodeColumn = await query("SHOW COLUMNS FROM orders LIKE 'affiliateCode'");
      if (!affiliateCodeColumn || affiliateCodeColumn.length === 0) {
        await query("ALTER TABLE orders ADD COLUMN affiliateCode VARCHAR(64) NULL AFTER trackingUpdates");
      }
    } catch (colErr) { console.warn('Failed to add orders.affiliateCode column:', colErr); }

    await query(`
      CREATE TABLE IF NOT EXISTS affiliates (
        id VARCHAR(64) PRIMARY KEY, userEmail VARCHAR(255) NOT NULL UNIQUE,
        fullName VARCHAR(255) NOT NULL, phone VARCHAR(50), code VARCHAR(64) NOT NULL UNIQUE,
        status VARCHAR(20) NOT NULL, commissionRate DECIMAL(5,2) NOT NULL DEFAULT 10,
        payoutMethod VARCHAR(100), payoutDetails TEXT, createdAt VARCHAR(100) NOT NULL,
        INDEX idx_affiliates_code (code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await query(`CREATE TABLE IF NOT EXISTS affiliate_users (
      id VARCHAR(64) PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE, fullName VARCHAR(255) NOT NULL,
      phone VARCHAR(50), password VARCHAR(255) NOT NULL, createdAt VARCHAR(100) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);
    await query(`
      CREATE TABLE IF NOT EXISTS affiliate_commissions (
        id VARCHAR(64) PRIMARY KEY, affiliateId VARCHAR(64) NOT NULL, affiliateCode VARCHAR(64) NOT NULL,
        orderId VARCHAR(255) NOT NULL UNIQUE, orderTotal DECIMAL(10,2) NOT NULL,
        commissionRate DECIMAL(5,2) NOT NULL, amount DECIMAL(10,2) NOT NULL,
        status VARCHAR(20) NOT NULL, createdAt VARCHAR(100) NOT NULL, paidAt VARCHAR(100) NULL,
        INDEX idx_commissions_affiliate (affiliateId), INDEX idx_commissions_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await query(`CREATE TABLE IF NOT EXISTS affiliate_clicks (
      id VARCHAR(80) PRIMARY KEY, affiliateId VARCHAR(64) NOT NULL, affiliateCode VARCHAR(64) NOT NULL,
      createdAt VARCHAR(100) NOT NULL, visitorHash VARCHAR(64), source VARCHAR(100),
      INDEX idx_affiliate_clicks_affiliate (affiliateId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);
    await query(`CREATE TABLE IF NOT EXISTS affiliate_payouts (
      id VARCHAR(80) PRIMARY KEY, affiliateId VARCHAR(64) NOT NULL, amount DECIMAL(10,2) NOT NULL,
      status VARCHAR(20) NOT NULL, paymentMethod VARCHAR(100), transactionReference VARCHAR(255),
      requestedAt VARCHAR(100) NOT NULL, paidAt VARCHAR(100), processedBy VARCHAR(255), commissionIds TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);
    await query(`CREATE TABLE IF NOT EXISTS affiliate_settings (
      id TINYINT PRIMARY KEY, cookieDays INT NOT NULL, defaultCommissionRate DECIMAL(5,2) NOT NULL,
      minimumPayout DECIMAL(10,2) NOT NULL, returnWindowDays INT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);
    for (const [column, definition] of [
      ['instagramUsername', 'VARCHAR(255) NULL'], ['instagramProfileUrl', 'VARCHAR(500) NULL'], ['city', 'VARCHAR(255) NULL'],
      ['upiId', 'VARCHAR(255) NULL'], ['termsAcceptedAt', 'VARCHAR(100) NULL']
    ]) { try { const found = await query(`SHOW COLUMNS FROM affiliates LIKE '${column}'`); if (!found?.length) await query(`ALTER TABLE affiliates ADD COLUMN ${column} ${definition}`); } catch {} }
    try { await query('ALTER TABLE affiliates MODIFY COLUMN code VARCHAR(64) NULL'); } catch {}

    // 4. Reviews Table
    await query(`
      CREATE TABLE IF NOT EXISTS reviews (
        id VARCHAR(255) PRIMARY KEY,
        productId VARCHAR(255) NOT NULL,
        productName VARCHAR(255) NOT NULL,
        userName VARCHAR(255) NOT NULL,
        userEmail VARCHAR(255) NOT NULL,
        rating INT NOT NULL,
        comment TEXT,
        isApproved TINYINT(1) DEFAULT 1,
        date VARCHAR(50) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 5. Blogs Table
    await query(`
      CREATE TABLE IF NOT EXISTS blogs (
        id VARCHAR(255) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        slug VARCHAR(255) NOT NULL,
        summary TEXT,
        content TEXT,
        image TEXT,
        author VARCHAR(255) NOT NULL,
        date VARCHAR(50) NOT NULL,
        categories TEXT,
        readTime VARCHAR(50) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 6. FAQs Table
    await query(`
      CREATE TABLE IF NOT EXISTS faqs (
        id VARCHAR(255) PRIMARY KEY,
        category VARCHAR(255) NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 7. Coupons Table
    await query(`
      CREATE TABLE IF NOT EXISTS coupons (
        code VARCHAR(100) PRIMARY KEY,
        discountType VARCHAR(50) NOT NULL,
        value DECIMAL(10,2) NOT NULL,
        minOrderValue DECIMAL(10,2) NOT NULL,
        maxDiscount DECIMAL(10,2),
        expiryDate VARCHAR(50) NOT NULL,
        active TINYINT(1) DEFAULT 1
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 8. Settings Table
    await query(`
      CREATE TABLE IF NOT EXISTS settings (
        id VARCHAR(50) PRIMARY KEY,
        logoName VARCHAR(255) NOT NULL,
        logoUrl MEDIUMTEXT,
        contactEmail VARCHAR(255) NOT NULL,
        contactPhone VARCHAR(255) NOT NULL,
        address TEXT NOT NULL,
        facebook VARCHAR(255),
        instagram VARCHAR(255),
        twitter VARCHAR(255),
        defaultTaxPercentage DECIMAL(5,2) NOT NULL,
        baseShippingCharge DECIMAL(10,2) NOT NULL,
        freeShippingThreshold DECIMAL(10,2) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Ensure the column logoUrl is MEDIUMTEXT even if the table was created previously with a smaller length
    try {
      const columns = await query("SHOW COLUMNS FROM settings LIKE 'logoUrl'");
      if (columns && columns.length > 0) {
        await query("ALTER TABLE settings MODIFY COLUMN logoUrl MEDIUMTEXT");
        console.log("MySQL settings.logoUrl column altered to MEDIUMTEXT successfully.");
      } else {
        await query("ALTER TABLE settings ADD COLUMN logoUrl MEDIUMTEXT AFTER logoName");
        console.log("MySQL settings.logoUrl column added as MEDIUMTEXT successfully.");
      }
    } catch (colErr) {
      console.warn("Failed to dynamically alter/add settings.logoUrl column (will rely on default schema):", colErr);
    }

    // 9. Activity Logs Table
    await query(`
      CREATE TABLE IF NOT EXISTS activityLogs (
        id VARCHAR(255) PRIMARY KEY,
        timestamp VARCHAR(100) NOT NULL,
        userEmail VARCHAR(255) NOT NULL,
        action VARCHAR(255) NOT NULL,
        details TEXT NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 10. Payments Table
    await query(`
      CREATE TABLE IF NOT EXISTS payments (
        id VARCHAR(255) PRIMARY KEY,
        orderId VARCHAR(255) NOT NULL,
        userEmail VARCHAR(255) NOT NULL,
        amount DECIMAL(10,2) NOT NULL,
        paymentMethod VARCHAR(100) NOT NULL,
        transactionReference VARCHAR(255) NOT NULL,
        status VARCHAR(50) NOT NULL,
        createdAt VARCHAR(100) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 11. Doctors Table
    await query(`
      CREATE TABLE IF NOT EXISTS doctors (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        title VARCHAR(255) NOT NULL,
        qualification VARCHAR(255) NOT NULL,
        experienceYears INT NOT NULL,
        specialties TEXT,
        languages TEXT,
        fee DECIMAL(10,2) NOT NULL,
        originalFee DECIMAL(10,2),
        rating DECIMAL(3,2) NOT NULL,
        reviewsCount INT NOT NULL,
        image TEXT,
        bio TEXT,
        availableDays TEXT,
        nextAvailable VARCHAR(100)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 12. Doctor Appointments Table
    await query(`
      CREATE TABLE IF NOT EXISTS doctor_appointments (
        id VARCHAR(255) PRIMARY KEY,
        doctorId VARCHAR(255) NOT NULL,
        doctorName VARCHAR(255) NOT NULL,
        doctorSpecialty VARCHAR(255) NOT NULL,
        doctorImage TEXT,
        doctorQualification VARCHAR(255),
        patientName VARCHAR(255) NOT NULL,
        patientAge INT NOT NULL,
        patientGender VARCHAR(50) NOT NULL,
        patientPhone VARCHAR(50) NOT NULL,
        patientEmail VARCHAR(255) NOT NULL,
        date VARCHAR(50) NOT NULL,
        timeSlot VARCHAR(50) NOT NULL,
        consultationMode VARCHAR(50) NOT NULL,
        healthConcern TEXT,
        previousHistory TEXT,
        medicalReports MEDIUMTEXT,
        patientPhoto MEDIUMTEXT,
        fee DECIMAL(10,2) NOT NULL,
        status VARCHAR(50) NOT NULL,
        bookingDate VARCHAR(50) NOT NULL,
        meetingLink TEXT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Ensure columns in doctor_appointments table for existing deployments
    try {
      const docAppCols = await query("SHOW COLUMNS FROM doctor_appointments LIKE 'patientPhoto'");
      if (!docAppCols || docAppCols.length === 0) {
        await query("ALTER TABLE doctor_appointments ADD COLUMN patientPhoto MEDIUMTEXT AFTER medicalReports");
      }
    } catch {}
    try {
      const docImgCols = await query("SHOW COLUMNS FROM doctor_appointments LIKE 'doctorImage'");
      if (!docImgCols || docImgCols.length === 0) {
        await query("ALTER TABLE doctor_appointments ADD COLUMN doctorImage TEXT AFTER doctorSpecialty");
      }
    } catch {}
    try {
      const docQualCols = await query("SHOW COLUMNS FROM doctor_appointments LIKE 'doctorQualification'");
      if (!docQualCols || docQualCols.length === 0) {
        await query("ALTER TABLE doctor_appointments ADD COLUMN doctorQualification VARCHAR(255) AFTER doctorImage");
      }
    } catch {}

    // Uploaded images, referenced from other tables as /api/media/<id>.<ext>
    await query(`
      CREATE TABLE IF NOT EXISTS media (
        id CHAR(40) PRIMARY KEY,
        mimeType VARCHAR(100) NOT NULL,
        data LONGBLOB NOT NULL,
        createdAt VARCHAR(50) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    tablesReady = true;
    console.log('MySQL Database Tables verified/created successfully!');
  } catch (error) {
    console.error('Error during MySQL tables DDL setup:', error);
  }
}
