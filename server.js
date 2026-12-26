require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require("socket.io");
const mongoose = require('mongoose');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { 
  cors: { origin: "*", methods: ["GET", "POST", "PUT", "DELETE"] } 
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));

// 🔒 ระบบเช็กวันหมดอายุรายเดือน (ตั้งค่า EXPIRE_DATE ใน Render เช่น 2027-01-25)
app.use('/api', (req, res, next) => {
    const expireDateStr = process.env.EXPIRE_DATE;
    if (expireDateStr) {
        const today = new Date();
        const expireDate = new Date(expireDateStr + "T23:59:59+07:00");
        if (today > expireDate) {
            return res.status(403).json({
                status: 'expired',
                message: 'ระบบหมดอายุการใช้งาน กรุณาติดต่อผู้ดูแลเพื่อต่ออายุ'
            });
        }
    }
    next();
});

app.get('/keep-awake', (req, res) => res.status(200).send('I am awake!'));

// ==========================================
// 💽 เชื่อมต่อฐานข้อมูล MongoDB
// ==========================================
if (process.env.MONGODB_URI) {
    mongoose.connect(process.env.MONGODB_URI, {
        useNewUrlParser: true,
        useUnifiedTopology: true
    })
    .then(() => console.log('✅ เชื่อมต่อ MongoDB สำเร็จ!'))
    .catch(err => console.log('❌ เชื่อมต่อ MongoDB ล้มเหลว:', err));
} else {
    console.log('⚠️ ไม่พบ MONGODB_URI ใน Environment Variables');
}

// ==========================================
// 📦 สร้าง Schema (โครงสร้างฐานข้อมูล)
// ==========================================
const userSchema = new mongoose.Schema({
    id: String, firstName: String, lastName: String, phone: String, 
    bankName: String, bankAccount: String, password: String, 
    credit: { type: Number, default: 0 }, 
    isBanned: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});
const User = mongoose.model('User', userSchema);

const billSchema = new mongoose.Schema({
    billId: String, customerName: String, totalAmount: Number, 
    items: Array, 
    status: { type: String, default: 'pending' }, 
    winAmount: { type: Number, default: 0 }, 
    createdAt: { type: Date, default: Date.now }
});
const Bill = mongoose.model('Bill', billSchema);

const depositSchema = new mongoose.Schema({
    id: String, phone: String, name: String, amount: Number, 
    slipImage: String, status: String, createdAt: { type: Date, default: Date.now }
});
const Deposit = mongoose.model('Deposit', depositSchema);

const withdrawalSchema = new mongoose.Schema({
    id: String, phone: String, name: String, bankName: String, 
    bankAccount: String, amount: Number, status: String, 
    createdAt: { type: Date, default: Date.now }
});
const Withdrawal = mongoose.model('Withdrawal', withdrawalSchema);

const appDataSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed
});
const AppData = mongoose.model('AppData', appDataSchema);

// ==========================================
// 👨‍💼 ระบบพนักงาน (Employee Schema + Permissions)
// ==========================================
const employeeSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    name: { type: String, required: true },
    role: { type: String, default: 'employee' },
    permissions: { type: [String], default: ['ticket'] },
    token: { type: String },
    createdAt: { type: Date, default: Date.now }
});
const Employee = mongoose.model('Employee', employeeSchema);

// ==========================================
// 🕵️ ระบบเก็บประวัติการทำงาน (Audit Log + IP)
// ==========================================
const activityLogSchema = new mongoose.Schema({
    adminName: String, 
    adminRole: String, 
    action: String,    
    target: String,    
    details: String,   
    createdAt: { type: Date, default: Date.now }
});
const ActivityLog = mongoose.model('ActivityLog', activityLogSchema);

const getReqMeta = (req) => {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '-';
    const ua = (req.headers['user-agent'] || '').slice(0, 80);
    return { ip, ua };
};

const logActivity = async (req, action, target, details, overrideUser = null) => {
    try {
        const userObj = overrideUser || req.user;
        const adminName = userObj ? userObj.name : 'System';
        const adminRole = userObj ? userObj.role : 'system';
        const { ip } = getReqMeta(req);
        await ActivityLog.create({
            adminName,
            adminRole,
            action,
            target,
            details: `${details} | IP: ${ip}`
        });
    } catch (err) { console.error('Log Error:', err); }
};

// ==========================================
// 📢 ระบบส่งแจ้งเตือน Telegram + Helper รวมแจ้งเตือน
// ==========================================
const sendTelegramNotify = async (message) => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
      console.log(`[Telegram]:\n${message.replace(/<[^>]*>?/gm, '')}`);
      return; 
  }
  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
  } catch (error) { console.error('❌ ส่ง Telegram ไม่สำเร็จ'); }
};

const notifyAll = (socketEvent, socketPayload, telegramHtml) => {
    if (socketEvent) io.emit(socketEvent, socketPayload);
    if (telegramHtml) sendTelegramNotify(telegramHtml);
};

let currentAdminOTP = null;

// ==========================================
// 🔐 ระบบยืนยันตัวตนและตรวจสอบสิทธิ์
// ==========================================
const checkAuth = async (req, res, next) => {
    const token = req.headers['authorization'];
    const { ip } = getReqMeta(req);

    if (!token) {
        sendTelegramNotify(`⚠️ <b>พยายามเข้าถึง API โดยไม่มี Token (403)</b>\nPath: <code>${req.method} ${req.originalUrl}</code>\nIP: <code>${ip}</code>`);
        return res.status(403).json({ status: 'error', message: 'Unauthorized' });
    }

    if (token === (process.env.ADMIN_PIN || "1234")) {
        req.user = { role: 'master', name: 'Admin Master', permissions: ['*'] };
        return next();
    }

    try {
        const emp = await Employee.findOne({ token: token });
        if (emp) {
            req.user = { role: emp.role, name: emp.name, id: emp._id, permissions: emp.permissions || [] };
            return next();
        }
    } catch (e) {}

    sendTelegramNotify(`⚠️ <b>ปฏิเสธการเข้าถึง API (403)</b>\nPath: <code>${req.method} ${req.originalUrl}</code>\nIP: <code>${ip}</code>`);
    res.status(403).json({ status: 'error', message: 'Unauthorized: ปฏิเสธการเข้าถึง' });
};

const requirePermission = (perm) => (req, res, next) => {
    if (!req.user) return res.status(403).json({ status: 'error', message: 'Unauthorized' });
    if (req.user.role === 'master' || (Array.isArray(req.user.permissions) && req.user.permissions.includes('*'))) {
        return next();
    }
    if (Array.isArray(req.user.permissions) && req.user.permissions.includes(perm)) {
        return next();
    }
    const { ip } = getReqMeta(req);
    logActivity(req, '🚫 พยายามใช้ฟีเจอร์เกินสิทธิ์', `${req.method} ${req.originalUrl}`, `ต้องใช้สิทธิ์: ${perm}`);
    sendTelegramNotify(
        `🚨 <b>พนักงานพยายามเข้าถึงฟีเจอร์ที่ไม่มีสิทธิ์</b>\n` +
        `ผู้ใช้: <b>${req.user.name}</b> (${req.user.role})\n` +
        `Path: <code>${req.method} ${req.originalUrl}</code>\n` +
        `สิทธิ์ที่ขาด: <code>${perm}</code>\n` +
        `IP: <code>${ip}</code>`
    );
    return res.status(403).json({ status: 'error', message: 'ไม่มีสิทธิ์ใช้งานฟีเจอร์นี้' });
};

app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    const { ip } = getReqMeta(req);

    if (username === 'admin' && password === (process.env.ADMIN_PIN || "1234")) {
        currentAdminOTP = Math.floor(100000 + Math.random() * 900000).toString();
        await logActivity(req, '🔐 ขอ OTP ล็อกอิน', 'admin', 'แอดมินหลักขอรหัส OTP ผ่าน Telegram', { name: 'Admin Master', role: 'master' });
        await sendTelegramNotify(`🔐 <b>แจ้งเตือนเข้าสู่ระบบแอดมินหลัก</b>\n🔑 รหัส OTP คือ: <b>${currentAdminOTP}</b>\n⏳ รหัสใช้ได้ครั้งเดียว\nIP: <code>${ip}</code>`);
        return res.json({ status: 'require_otp', message: 'ส่ง OTP ไป Telegram แล้ว', role: 'master', permissions: ['*'] });
    }

    try {
        const emp = await Employee.findOne({ username, password });
        if (emp) {
            const newToken = 'EMP-' + Math.random().toString(36).substr(2) + Date.now().toString(36);
            emp.token = newToken;
            await emp.save();

            const perms = emp.permissions || [];
            await logActivity(req, '🔓 เข้าสู่ระบบ', emp.username, `พนักงาน: ${emp.name} | สิทธิ์: ${perms.join(', ') || 'ไม่มี'}`, { name: emp.name, role: emp.role });
            await sendTelegramNotify(`👨‍💼 <b>พนักงานเข้าสู่ระบบ</b>\nชื่อ: ${emp.name}\nUser: ${emp.username}\nIP: <code>${ip}</code>`);
            return res.json({ status: 'success', token: newToken, role: emp.role, name: emp.name, permissions: perms });
        }
    } catch (e) {}

    await logActivity(req, '❌ ล็อกอินล้มเหลว', username || '-', `พยายามเข้าสู่ระบบไม่สำเร็จ`, { name: username || 'Unknown', role: 'guest' });
    sendTelegramNotify(`⚠️ <b>แจ้งเตือนล็อกอินหลังบ้านล้มเหลว</b>\nUser: <code>${username || '-'}</code>\nIP: <code>${ip}</code>`);
    res.status(401).json({ status: 'error', message: 'ชื่อผู้ใช้ หรือ รหัสผ่าน ไม่ถูกต้อง' });
});

app.post('/api/admin/verify_otp', async (req, res) => {
    const { otp } = req.body;
    const { ip } = getReqMeta(req);
    if (currentAdminOTP && otp === currentAdminOTP) {
        currentAdminOTP = null;
        await logActivity(req, '✅ ยืนยัน OTP สำเร็จ', 'admin', 'แอดมินหลักเข้าสู่ระบบสำเร็จ', { name: 'Admin Master', role: 'master' });
        sendTelegramNotify(`✅ <b>แอดมินหลักยืนยัน OTP สำเร็จ</b>\nIP: <code>${ip}</code>`);
        res.json({ status: 'success', token: (process.env.ADMIN_PIN || "1234"), role: 'master', name: 'Admin Master', permissions: ['*'] });
    } else {
        sendTelegramNotify(`⚠️ <b>กรอก OTP แอดมินหลักผิด</b>\nIP: <code>${ip}</code>`);
        res.status(401).json({ status: 'error', message: 'รหัส OTP ไม่ถูกต้อง' });
    }
});

// ==========================================
// 👨‍💼 API สำหรับจัดการบัญชีพนักงาน (เพิ่ม/ลบ/ดู/แก้สิทธิ์)
// ==========================================
app.get('/api/admin/employees', checkAuth, async (req, res) => {
    if (req.user.role !== 'master') return res.status(403).json({ status: 'error', message: 'เฉพาะแอดมินหลักเท่านั้น' });
    const emps = await Employee.find({}, '-password').sort({ createdAt: -1 });
    res.json({ status: 'success', data: emps });
});

app.post('/api/admin/employees', checkAuth, async (req, res) => {
    if (req.user.role !== 'master') return res.status(403).json({ status: 'error', message: 'ไม่มีสิทธิ์' });
    try {
        const perms = Array.isArray(req.body.permissions) ? req.body.permissions : ['ticket'];
        const newEmp = new Employee({
            username: req.body.username,
            password: req.body.password,
            name: req.body.name,
            permissions: perms
        });
        await newEmp.save();
        const { ip } = getReqMeta(req);
        logActivity(req, '➕ เพิ่มพนักงาน', req.body.username, `ชื่อ: ${req.body.name} | สิทธิ์: ${perms.join(', ') || 'ไม่มี'}`);
        notifyAll('data_updated', { message: `👨‍💼 เพิ่มพนักงานใหม่: ${req.body.name}` }, `👨‍💼 <b>เพิ่มบัญชีพนักงานใหม่</b>\nชื่อ: ${req.body.name}\nUser: ${req.body.username}\nสิทธิ์: ${perms.join(', ') || 'ไม่มี'}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
        res.json({ status: 'success', message: 'เพิ่มบัญชีพนักงานสำเร็จ' });
    } catch(e) {
        res.status(400).json({ status: 'error', message: 'Username นี้มีการใช้งานแล้วค่ะ' });
    }
});

app.put('/api/admin/employees/:id/permissions', checkAuth, async (req, res) => {
    if (req.user.role !== 'master') return res.status(403).json({ status: 'error', message: 'ไม่มีสิทธิ์' });
    const perms = Array.isArray(req.body.permissions) ? req.body.permissions : [];
    const emp = await Employee.findByIdAndUpdate(req.params.id, { permissions: perms }, { new: true });
    if (!emp) return res.status(404).json({ status: 'error', message: 'ไม่พบพนักงาน' });
    const { ip } = getReqMeta(req);
    logActivity(req, '🔑 อัปเดตสิทธิ์พนักงาน', emp.username, `ชื่อ: ${emp.name} | สิทธิ์: ${perms.join(', ') || 'ไม่มี'}`);
    sendTelegramNotify(`🔑 <b>อัปเดตสิทธิ์พนักงาน</b>\nชื่อ: ${emp.name} (${emp.username})\nสิทธิ์ใหม่: ${perms.join(', ') || 'ไม่มี'}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
    res.json({ status: 'success', message: 'อัปเดตสิทธิ์สำเร็จ', data: emp });
});

app.delete('/api/admin/employees/:id', checkAuth, async (req, res) => {
    if (req.user.role !== 'master') return res.status(403).json({ status: 'error', message: 'ไม่มีสิทธิ์' });
    const emp = await Employee.findByIdAndDelete(req.params.id);
    if (emp) {
        const { ip } = getReqMeta(req);
        logActivity(req, '🗑️ ลบพนักงาน', emp.username, `ชื่อ: ${emp.name}`);
        notifyAll('data_updated', { message: `🗑️ ลบพนักงาน: ${emp.name}` }, `🗑️ <b>ลบบัญชีพนักงาน</b>\nชื่อ: ${emp.name} (${emp.username})\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
    }
    res.json({ status: 'success', message: 'ลบพนักงานเรียบร้อย' });
});

app.get('/api/admin/activity-logs', checkAuth, async (req, res) => {
    if (req.user.role !== 'master') return res.status(403).json({ status: 'error', message: 'เฉพาะเจ้าของเว็บเท่านั้น' });
    const logs = await ActivityLog.find().sort({ createdAt: -1 }).limit(300);
    res.json({ status: 'success', data: logs });
});

// ==========================================
// 👤 API ระบบสมาชิกลูกค้า
// ==========================================
app.post('/api/register', async (req, res) => {
    try {
        const { firstName, lastName, phone, bankName, bankAccount, password } = req.body;
        if (!firstName || !phone || !password) return res.status(400).json({ status: 'error', message: 'ข้อมูลไม่ครบถ้วน' });
        
        const existingUser = await User.findOne({ phone: phone });
        if (existingUser) return res.status(400).json({ status: 'error', message: 'เบอร์โทรศัพท์นี้ถูกใช้งานแล้ว' });
        
        const newUser = new User({ id: Date.now().toString(), firstName, lastName, phone, bankName, bankAccount, password, credit: 0, isBanned: false });
        await newUser.save();

        logActivity(req, '🎉 สมัครสมาชิกใหม่', phone, `ชื่อ: ${firstName} ${lastName || ''} | บัญชี: ${bankName || '-'} ${bankAccount || ''}`, { name: 'ลูกค้าสมัครเอง', role: 'user' });
        notifyAll(
            'data_updated',
            { message: `🎉 สมาชิกใหม่: ${firstName} ${lastName || ''} (${phone})` },
            `🎉 <b>สมาชิกลูกค้าใหม่!</b>\nชื่อ: ${firstName} ${lastName || ''}\nเบอร์: ${phone}\nบัญชี: ${bankName || '-'} ${bankAccount || ''}`
        );
        res.json({ status: 'success', message: 'สมัครสมาชิกสำเร็จ!' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/login', async (req, res) => {
    try {
        const { phone, password } = req.body;
        const user = await User.findOne({ phone: phone });
        
        if (!user) return res.json({ status: 'error', message: 'ไม่พบเบอร์โทรศัพท์นี้ในระบบ' });
        if (user.password !== password) return res.json({ status: 'error', message: 'รหัสผ่านไม่ถูกต้อง' });
        if (user.isBanned) return res.json({ status: 'error', message: '🚫 บัญชีนี้ถูกระงับการใช้งาน' });

        res.json({ status: 'success', data: { phone: user.phone, name: `${user.firstName} ${user.lastName}`, credit: user.credit } });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.get('/api/user/profile/:phone', async (req, res) => {
    try {
        const user = await User.findOne({ phone: req.params.phone });
        if (!user) return res.status(404).json({ status: 'error', message: 'ไม่พบผู้ใช้งาน' });
        res.json({ status: 'success', data: { name: `${user.firstName} ${user.lastName}`, phone: user.phone, credit: user.credit, bankName: user.bankName, bankAccount: user.bankAccount } });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.get('/api/users', checkAuth, requirePermission('result'), async (req, res) => {
    try { 
        const users = await User.find().sort({ createdAt: -1 });
        res.json({ status: 'success', data: users }); 
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.put('/api/users/:phone/credit', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const user = await User.findOne({ phone: req.params.phone });
        if (!user) return res.status(404).json({ status: 'error', message: 'ไม่พบผู้ใช้งาน' });
        
        const amount = parseFloat(req.body.amount);
        const beforeCredit = user.credit || 0;
        user.credit = beforeCredit + amount;
        await user.save();
        
        const { ip } = getReqMeta(req);
        logActivity(req, '➕ เพิ่มเครดิต', user.phone, `จาก ${beforeCredit.toLocaleString()} → ${user.credit.toLocaleString()} ฿ (+${amount.toLocaleString()})`);
        io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'add' });
        notifyAll(
            'data_updated',
            { message: `➕ เพิ่มเครดิต ${amount} ฿ ให้ ${user.phone}` },
            `➕ <b>เพิ่มเครดิตลูกค้า</b>\nลูกค้า: ${user.firstName} ${user.lastName || ''} (${user.phone})\nยอดเพิ่ม: +${amount} ฿\nก่อนหน้า: ${beforeCredit} → คงเหลือ: <b>${user.credit} ฿</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
        );

        res.json({ status: 'success', message: 'อัปเดตเครดิตสำเร็จ', newCredit: user.credit });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.put('/api/users/:phone/reduce-credit', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const user = await User.findOne({ phone: req.params.phone });
        if (!user) return res.status(404).json({ status: 'error', message: 'ไม่พบผู้ใช้งาน' });
        
        const amount = parseFloat(req.body.amount);
        const beforeCredit = user.credit || 0;
        if (beforeCredit < amount) return res.status(400).json({ status: 'error', message: 'เครดิตไม่พอให้หัก' });

        user.credit = beforeCredit - amount;
        await user.save();
        
        const { ip } = getReqMeta(req);
        logActivity(req, '➖ ลดเครดิต', user.phone, `จาก ${beforeCredit.toLocaleString()} → ${user.credit.toLocaleString()} ฿ (-${amount.toLocaleString()})`);
        io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'reduce' });
        notifyAll(
            'data_updated',
            { message: `➖ หักเครดิต ${amount} ฿ จาก ${user.phone}` },
            `➖ <b>ลดเครดิตลูกค้า</b>\nลูกค้า: ${user.firstName} ${user.lastName || ''} (${user.phone})\nยอดหัก: -${amount} ฿\nก่อนหน้า: ${beforeCredit} → คงเหลือ: <b>${user.credit} ฿</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
        );

        res.json({ status: 'success', message: 'ลดเครดิตสำเร็จ' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.delete('/api/users/:phone', checkAuth, requirePermission('result'), async (req, res) => {
    try {
        const user = await User.findOneAndDelete({ phone: req.params.phone });
        if (!user) return res.status(404).json({ status: 'error', message: 'ไม่พบข้อมูลลูกค้านี้' });
        
        const { ip } = getReqMeta(req);
        logActivity(req, '🗑️ ลบลูกค้า', req.params.phone, `ชื่อ: ${user.firstName} ${user.lastName || ''} | เครดิตเดิม: ${(user.credit || 0).toLocaleString()} ฿`);
        notifyAll('data_updated', { message: `🗑️ ลบลูกค้า ${req.params.phone}` }, `🚨 <b>ลบข้อมูลลูกค้า</b>\nเบอร์: ${req.params.phone}\nชื่อ: ${user.firstName} ${user.lastName || ''}\nเครดิตเดิม: ${user.credit || 0} ฿\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
        res.json({ status: 'success', message: 'ลบข้อมูลสำเร็จ' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/user/updateBank/:phone', checkAuth, requirePermission('result'), async (req, res) => {
    try {
        const { bankName, bankAccount } = req.body;
        const oldUser = await User.findOne({ phone: req.params.phone });
        const oldInfo = oldUser ? `${oldUser.bankName || '-'} ${oldUser.bankAccount || '-'}` : '-';
        await User.updateOne({ phone: req.params.phone }, { bankName, bankAccount });
        const { ip } = getReqMeta(req);
        logActivity(req, '🏦 แก้ไขบัญชีลูกค้า', req.params.phone, `จาก ${oldInfo} → ${bankName} ${bankAccount}`);
        notifyAll('data_updated', { message: `🏦 อัปเดตบัญชี ${req.params.phone}` }, `🚨 <b>แก้ไขบัญชีธนาคารลูกค้า</b>\nเบอร์: ${req.params.phone}\nเดิม: ${oldInfo}\nใหม่: ${bankName} ${bankAccount}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
        res.json({ status: 'success', message: 'อัปเดตบัญชีสำเร็จ' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/user/ban/:phone', checkAuth, requirePermission('result'), async (req, res) => {
    try {
        await User.updateOne({ phone: req.params.phone }, { isBanned: true });
        const { ip } = getReqMeta(req);
        logActivity(req, '🚫 แบนลูกค้า', req.params.phone, `ระงับการใช้งาน`);
        notifyAll('data_updated', { message: `🚫 แบนลูกค้า ${req.params.phone}` }, `🚫 <b>ระงับการใช้งานลูกค้า</b>\nเบอร์: ${req.params.phone}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
        res.json({ status: 'success', message: 'แบนสำเร็จ' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/user/unban/:phone', checkAuth, requirePermission('result'), async (req, res) => {
    try {
        await User.updateOne({ phone: req.params.phone }, { isBanned: false });
        const { ip } = getReqMeta(req);
        logActivity(req, '✅ ปลดแบนลูกค้า', req.params.phone, `คืนสิทธิ์การใช้งาน`);
        notifyAll('data_updated', { message: `✅ ปลดแบนลูกค้า ${req.params.phone}` }, `✅ <b>ปลดระงับการใช้งานลูกค้า</b>\nเบอร์: ${req.params.phone}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
        res.json({ status: 'success', message: 'ปลดแบนสำเร็จ' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

// ==========================================
// 💸 API ฝาก / ถอนเงิน
// ==========================================
app.get('/api/admin/bank-info', async (req, res) => {
    try {
        const doc = await AppData.findOne({ key: 'adminBank' });
        const adminBank = doc ? doc.value : {
            bankName: "ธนาคารกสิกรไทย",
            accountName: "กรุณาตั้งค่าเลขบัญชีที่หน้าแอดมิน",
            accountNumber: "-"
        };
        res.json({ status: 'success', data: adminBank });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/deposit', async (req, res) => {
    try {
        const { phone, amount, slipImage } = req.body;
        const user = await User.findOne({ phone });
        if (!user) return res.status(404).json({ status: 'error', message: 'ไม่พบผู้ใช้' });
        
        const depositId = 'DP' + Date.now().toString().slice(-6);
        await Deposit.create({ id: depositId, phone, name: `${user.firstName} ${user.lastName}`, amount, slipImage, status: 'pending' });
        
        notifyAll(
            'data_updated',
            { message: `💸 แจ้งฝากใหม่: ${user.firstName} (${amount} ฿)` },
            `💸 <b>แจ้งฝากเงินใหม่!</b>\nรหัส: ${depositId}\nจาก: ${user.firstName} ${user.lastName} (${phone})\nยอด: <b>${amount} ฿</b>\nรอตรวจสอบสลิป`
        );

        res.json({ status: 'success', message: 'ส่งรายการแจ้งฝากเรียบร้อย' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.get('/api/admin/deposits', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const deposits = await Deposit.find().sort({ createdAt: -1 });
        res.json({ status: 'success', data: deposits });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/admin/approve-deposit', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const dp = await Deposit.findOne({ id: req.body.depositId });
        if (!dp || dp.status !== 'pending') return res.status(400).json({ status: 'error', message: 'รายการไม่ถูกต้อง' });
        
        dp.status = 'approved';
        await dp.save();
        
        const user = await User.findOne({ phone: dp.phone });
        let creditDetail = `ยอด ${dp.amount.toLocaleString()} ฿ (รหัส: ${dp.id})`;
        if (user) {
            const before = user.credit || 0;
            user.credit = before + dp.amount;
            await user.save();
            creditDetail = `ยอด ${dp.amount.toLocaleString()} ฿ | เครดิต ${before.toLocaleString()} → ${user.credit.toLocaleString()} ฿ (${dp.id})`;
            io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'add' });
        }
        
        const { ip } = getReqMeta(req);
        logActivity(req, '✅ อนุมัติฝากเงิน', dp.phone, creditDetail);
        notifyAll(
            'data_updated',
            { message: `✅ อนุมัติยอดฝาก ${dp.amount} ฿ (${dp.phone})` },
            `✅ <b>อนุมัติฝากเงินสำเร็จ</b>\nรหัส: ${dp.id}\nลูกค้า: ${dp.name || dp.phone}\nยอด: <b>${dp.amount} ฿</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
        );
        res.json({ status: 'success', message: 'อนุมัติเรียบร้อย' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.delete('/api/admin/deposits/:id', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const depositId = req.params.id;
        const deposit = await Deposit.findOneAndDelete({ id: depositId });
        
        if (deposit) {
            const { ip } = getReqMeta(req);
            logActivity(req, '🗑️ ลบรายการฝากเงิน', deposit.phone, `ลูกค้า: ${deposit.name || '-'} | ยอด ${deposit.amount.toLocaleString()} ฿ | สถานะเดิม: ${deposit.status} (${deposit.id})`);
            notifyAll(
                'data_updated',
                { message: `🗑️ ลบรายการฝาก ${deposit.id}` },
                `🚨 <b>ลบรายการฝากเงิน</b>\nรหัส: ${deposit.id}\nลูกค้า: ${deposit.phone}\nยอด: ${deposit.amount} ฿\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
            );
            res.json({ status: 'success', message: 'ลบประวัติสำเร็จ' });
        } else {
            res.status(404).json({ status: 'error', message: 'ไม่พบรายการแจ้งฝากนี้' });
        }
    } catch (error) {
        res.status(500).json({ status: 'error', message: error.message });
    }
});

app.post('/api/withdraw', async (req, res) => {
    try {
        const { phone, amount } = req.body;
        const user = await User.findOne({ phone });
        if (!user || user.credit < amount) return res.status(400).json({ status: 'error', message: 'ยอดเงินไม่พอ' });

        user.credit -= amount; 
        await user.save();

        const withdrawId = 'WD' + Date.now().toString().slice(-6);
        await Withdrawal.create({ id: withdrawId, phone, name: `${user.firstName} ${user.lastName}`, bankName: user.bankName, bankAccount: user.bankAccount, amount, status: 'pending' });
        
        io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'reduce' });
        notifyAll(
            'data_updated',
            { message: `💳 แจ้งถอนใหม่: ${user.firstName} (${amount} ฿)` },
            `💳 <b>แจ้งถอนเงินใหม่!</b>\nรหัส: ${withdrawId}\nจาก: ${user.firstName} ${user.lastName} (${phone})\nยอด: <b>${amount} ฿</b>\nธนาคาร: ${user.bankName} (${user.bankAccount})`
        );

        res.json({ status: 'success', message: 'แจ้งถอนเรียบร้อย' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.get('/api/admin/withdrawals', checkAuth, requirePermission('finance'), async (req, res) => {
    const wd = await Withdrawal.find().sort({ createdAt: -1 });
    res.json({ status: 'success', data: wd });
});

app.post('/api/admin/approve-withdraw', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const wd = await Withdrawal.findOne({ id: req.body.withdrawId });
        if (wd && wd.status === 'pending') {
            wd.status = 'approved';
            await wd.save();
            
            const user = await User.findOne({ phone: wd.phone });
            if (user) {
                io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'withdraw_success' });
            }
            const { ip } = getReqMeta(req);
            logActivity(req, '💳 อนุมัติถอนเงิน', wd.phone, `ลูกค้า: ${wd.name || '-'} | ยอด ${wd.amount.toLocaleString()} ฿ | ${wd.bankName || '-'} ${wd.bankAccount || '-'} (${wd.id})`);
            notifyAll(
                'data_updated',
                { message: `✅ อนุมัติถอน ${wd.amount} ฿ (${wd.phone})` },
                `✅ <b>อนุมัติถอนเงินสำเร็จ</b>\nรหัส: ${wd.id}\nลูกค้า: ${wd.name || wd.phone}\nยอด: <b>${wd.amount} ฿</b>\nบัญชี: ${wd.bankName} ${wd.bankAccount}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
            );
        }
        res.json({ status: 'success', message: 'อนุมัติเรียบร้อย' });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.post('/api/admin/reject-withdraw', checkAuth, requirePermission('finance'), async (req, res) => {
    try {
        const wd = await Withdrawal.findOne({ id: req.body.withdrawId });
        if(wd && wd.status === 'pending') {
            wd.status = 'rejected';
            await wd.save();
            
            const user = await User.findOne({ phone: wd.phone });
            let creditDetail = `คืนเครดิต ${wd.amount.toLocaleString()} ฿ (${wd.id})`;
            if (user) {
                const before = user.credit || 0;
                user.credit = before + wd.amount;
                await user.save();
                creditDetail = `คืนเครดิต ${wd.amount.toLocaleString()} ฿ | เครดิต ${before.toLocaleString()} → ${user.credit.toLocaleString()} ฿ (${wd.id})`;
                io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'withdraw_reject' });
            }
            const { ip } = getReqMeta(req);
            logActivity(req, '❌ ปฏิเสธถอนเงิน', wd.phone, creditDetail);
            notifyAll(
                'data_updated',
                { message: `❌ ปฏิเสธถอนและคืนเครดิต ${wd.amount} ฿ (${wd.phone})` },
                `❌ <b>ปฏิเสธถอนเงิน (คืนเครดิตแล้ว)</b>\nรหัส: ${wd.id}\nลูกค้า: ${wd.name || wd.phone}\nยอดคืน: <b>${wd.amount} ฿</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
            );
            res.json({ status: 'success', message: 'คืนเงินเรียบร้อย' });
        } else {
            res.status(400).json({ status: 'error', message: 'ไม่สามารถยกเลิกรายการนี้ได้' });
        }
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

// ==========================================
// 🧾 API จัดการบิลและประวัติการแทง
// ==========================================
app.post('/api/bills', async (req, res) => {
    try {
        const { customerName, lineUserId, items, timestamp } = req.body;
        
        if (!items || !Array.isArray(items)) {
            return res.status(400).json({ status: 'error', message: 'ข้อมูลรายการไม่ถูกต้อง' });
        }

        let totalAmount = 0; 
        let validItems = [];
        items.forEach(i => {
            let p = parseFloat(i.price);
            if (!isNaN(p) && p > 0) {
                totalAmount += p;
                validItems.push({ 
                    category: i.category || "ทั่วไป", 
                    type: i.type, 
                    number: String(i.number).trim(), 
                    price: p, 
                    rate: parseFloat(i.rate) || 0,
                    status: 'pending', 
                    winAmount: 0,
                    memo: i.memo || "-",
                    realTimestamp: i.realTimestamp || Date.now()
                });
            }
        });

        if (validItems.length === 0) throw new Error("ไม่มีรายการที่สามารถบันทึกได้");

        if (lineUserId) {
            const user = await User.findOne({ phone: lineUserId });
            if (user && user.credit >= totalAmount) {
                user.credit -= totalAmount;
                await user.save();
                io.emit('credit_updated', { phone: user.phone, newCredit: user.credit, type: 'reduce' });
            } else {
                return res.status(400).json({ status: 'error', message: 'เครดิตไม่พอ' });
            }
        }

        const d = new Date();
        const shortDate = String(d.getDate()).padStart(2, '0') + String(d.getMonth() + 1).padStart(2, '0');
        const billIdNew = `B${shortDate}-${Date.now().toString().slice(-3)}${Math.floor(1000 + Math.random() * 9000)}`;

        await Bill.create({ 
            billId: billIdNew, 
            customerName: customerName || "ลูกค้าทั่วไป", 
            totalAmount, 
            items: validItems,
            status: 'pending',
            winAmount: 0,
            createdAt: timestamp || Date.now()
        });

        const categoriesSummary = [...new Set(validItems.map(i => i.category))].join(', ');
        notifyAll(
            'data_updated',
            { message: `📥 บิลใหม่: ${customerName || "ลูกค้าทั่วไป"} (${totalAmount} ฿)`, targetPhone: lineUserId },
            `🧾 <b>โพยใหม่!</b>\nเลขบิล: ${billIdNew}\nลูกค้า: ${customerName || "ลูกค้าทั่วไป"}\nหมวด: ${categoriesSummary}\nจำนวน: ${validItems.length} รายการ\nยอดรวม: <b>${totalAmount} ฿</b>`
        );

        res.json({ status: 'success', billId: billIdNew });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.get('/api/bills', checkAuth, requirePermission('ticket'), async (req, res) => {
    try {
        const bills = await Bill.find().sort({ createdAt: -1 });
        let flatData = [];
        bills.forEach(b => {
            b.items.forEach(i => {
                flatData.push({ 
                    category: i.category, 
                    billId: b.billId, 
                    timestamp: b.createdAt, 
                    realTimestamp: i.realTimestamp || b.createdAt,
                    customer: b.customerName, 
                    type: i.type, 
                    number: i.number, 
                    price: i.price, 
                    status: i.status,
                    memo: i.memo || "-" 
                });
            });
        });
        res.json({ status: 'success', data: flatData });
    } catch (error) { res.status(500).json({ status: 'error', message: error.message }); }
});

app.put('/api/bills/:billId', checkAuth, requirePermission('ticket'), async (req, res) => {
    const oldBill = await Bill.findOne({ billId: req.params.billId });
    const newItems = Array.isArray(req.body.items) ? req.body.items : [];
    const newTotal = newItems.reduce((sum, i) => sum + (Number(i.price) || 0), 0);
    await Bill.updateOne(
        { billId: req.params.billId },
        { items: newItems, customerName: req.body.customerName, totalAmount: newTotal }
    );
    const oldTotal = oldBill ? (oldBill.totalAmount || 0) : 0;
    const oldCount = oldBill && Array.isArray(oldBill.items) ? oldBill.items.length : 0;
    const { ip } = getReqMeta(req);
    const detail = `ลูกค้า: ${req.body.customerName || '-'} | ยอด ${oldTotal.toLocaleString()} → ${newTotal.toLocaleString()} ฿ | รายการ ${oldCount} → ${newItems.length}`;

    logActivity(req, '✏️ แก้ไขบิลหวย', req.params.billId, detail);
    notifyAll(
        'data_updated',
        { message: `✏️ แก้ไขบิล ${req.params.billId}` },
        `🚨 <b>มีการแก้ไขบิลหวย</b>\nเลขบิล: <code>${req.params.billId}</code>\n${detail}\nโดย: <b>${req.user.name}</b> (${req.user.role})\nIP: <code>${ip}</code>`
    );
    res.json({ status: 'success', message: 'แก้ไขสำเร็จ' });
});

app.delete('/api/bills/:billId', checkAuth, requirePermission('ticket'), async (req, res) => {
    const bill = await Bill.findOneAndDelete({ billId: req.params.billId });
    const cats = bill && Array.isArray(bill.items) ? [...new Set(bill.items.map(i => i.category || 'ทั่วไป'))].join(', ') : '-';
    const itemCount = bill && Array.isArray(bill.items) ? bill.items.length : 0;
    const summary = bill
        ? `ลูกค้า: ${bill.customerName || '-'} | หมวด: ${cats} | ยอด: ${(bill.totalAmount || 0).toLocaleString()} ฿ (${itemCount} รายการ)`
        : 'ลบโพยออก';
    const { ip } = getReqMeta(req);

    logActivity(req, '🧾 ลบบิลหวย', req.params.billId, summary);
    notifyAll(
        'data_updated',
        { message: `🗑️ ลบบิล ${req.params.billId}` },
        `🚨 <b>ลบบิลหวย</b>\nเลขบิล: <code>${req.params.billId}</code>\n${summary}\nโดย: <b>${req.user.name}</b> (${req.user.role})\nIP: <code>${ip}</code>`
    );
    res.json({ status: 'success', message: 'ลบสำเร็จ' });
});

app.get('/api/history/:phone', async (req, res) => {
    const user = await User.findOne({ phone: req.params.phone });
    if (!user) return res.status(404).json({ status: 'error', message: 'ไม่พบผู้ใช้' });
    const fullName = `${user.firstName} ${user.lastName}`;
    const userBills = await Bill.find({ customerName: fullName }).sort({ createdAt: -1 });
    res.json({ status: 'success', data: userBills });
});

// ==========================================
// 🚀 API AppData (เก็บการตั้งค่าทุกอย่าง)
// ==========================================
app.get('/api/appdata', async (req, res) => {
    const allData = await AppData.find();
    let result = {};
    allData.forEach(d => result[d.key] = d.value);
    res.json({ status: 'success', data: result });
});

app.post('/api/appdata', checkAuth, async (req, res) => {
    const { key, value } = req.body;
    await AppData.updateOne({ key }, { value }, { upsert: true });
    const { ip } = getReqMeta(req);
    logActivity(req, '⚙️ อัปเดต AppData', key, `บันทึกการตั้งค่า`);
    const isSensitive = ['limits', 'rates', 'autoLimits', 'adminBank', 'clearance'].includes(key);
    const alertHtml = isSensitive
        ? `🚨 <b>แก้ไขการตั้งค่าสำคัญ (${key})</b>\nโดย: <b>${req.user.name}</b> (${req.user.role})\nIP: <code>${ip}</code>`
        : `⚙️ <b>อัปเดตข้อมูลระบบ</b>\nKey: <b>${key}</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`;
    notifyAll('data_updated', { message: `อัปเดตข้อมูล ${key} แล้ว 🔄` }, alertHtml);
    res.json({ status: 'success', message: 'ซิงค์ข้อมูลสำเร็จ' });
});

// ==========================================
// 🏆 API ตรวจผลรางวัล
// ==========================================
app.post('/api/admin/process-results', checkAuth, requirePermission('result'), async (req, res) => {
    try {
        const { category, top3, top2, bot2 } = req.body;
        const bills = await Bill.find();
        let totalWinners = 0;
        let totalPayout = 0;
        
        for (let bill of bills) {
            let billTotalWin = 0;
            let hasUpdate = false;
            let newItems = [];

            for (let item of bill.items) {
                if ((!category || item.category === category) && item.status === 'pending') {
                    let isWin = false;

                    if (item.type === '3 บน' && item.number === top3) { isWin = true; }
                    else if (item.type === '3 โต๊ด' && top3) {
                        let inputArr = item.number.split('').sort().join('');
                        let winArr = top3.split('').sort().join('');
                        if (inputArr === winArr) { isWin = true; }
                    }
                    else if (item.type === '2 บน' && item.number === top2) { isWin = true; }
                    else if (item.type === '2 ล่าง' && item.number === bot2) { isWin = true; }
                    else if (item.type === 'วิ่งบน' && top3 && top3.includes(item.number)) { isWin = true; }
                    else if (item.type === 'วิ่งล่าง' && bot2 && bot2.includes(item.number)) { isWin = true; }

                    if (isWin) {
                        item.status = 'win';
                        item.winAmount = item.price * (item.rate || 0); 
                        billTotalWin += item.winAmount;
                    } else {
                        item.status = 'lose';
                        item.winAmount = 0;
                    }
                    hasUpdate = true;
                }
                newItems.push(item);
            }

            if (hasUpdate) {
                let isAllProcessed = newItems.every(i => i.status !== 'pending');
                let finalStatus = bill.status || 'pending';
                
                if (isAllProcessed) {
                    let hasWin = newItems.some(i => i.status === 'win');
                    finalStatus = hasWin ? 'win' : 'lose';
                }

                await Bill.updateOne(
                    { _id: bill._id }, 
                    { 
                        items: newItems,
                        status: finalStatus, 
                        winAmount: (bill.winAmount || 0) + billTotalWin 
                    }
                );
            }

            if (billTotalWin > 0 && hasUpdate) {
                let allUsers = await User.find();
                let targetUser = allUsers.find(u => `${u.firstName} ${u.lastName}` === bill.customerName);
                if (targetUser) {
                    targetUser.credit = (targetUser.credit || 0) + billTotalWin;
                    await targetUser.save();
                    io.emit('credit_updated', { phone: targetUser.phone, newCredit: targetUser.credit, type: 'add' });
                }
                totalWinners += 1;
                totalPayout += billTotalWin;
            }
        }
        const { ip } = getReqMeta(req);
        logActivity(req, '🏆 ตรวจผลรางวัล', category || 'ทั้งหมด', `ถูกรางวัล ${totalWinners} บิล ยอดจ่าย ${totalPayout.toLocaleString()} บาท`);
        notifyAll(
            'data_updated',
            { message: `🏆 ประกาศผลรางวัลแล้ว! ปรับยอดให้ผู้โชคดีเรียบร้อย` },
            `🏆 <b>ตรวจผลรางวัลและจ่ายเงินสำเร็จ</b>\nหมวด: ${category || 'ทั้งหมด'}\nผล: 3บน=${top3 || '-'} | 2บน=${top2 || '-'} | 2ล่าง=${bot2 || '-'}\nถูกรางวัล: ${totalWinners} บิล\nยอดจ่ายรวม: <b>${totalPayout} ฿</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`
        );
        res.json({ status: 'success', message: 'ตรวจผลรางวัลและจ่ายเงินสำเร็จ' });
    } catch(err) { res.status(500).json({ status:'error', message: err.message }); }
});

app.get('/api/admin/popup-setting', async (req, res) => {
    const doc = await AppData.findOne({ key: 'popupSetting' });
    res.json({ status: 'success', data: doc ? doc.value : { isEnabled: false, imageUrl: "", text: "" } });
});

app.post('/api/admin/popup-setting', checkAuth, requirePermission('web'), async (req, res) => {
    await AppData.updateOne({ key: 'popupSetting' }, { value: req.body }, { upsert: true });
    const { ip } = getReqMeta(req);
    logActivity(req, '🪟 ตั้งค่าป๊อปอัป', 'popupSetting', `เปิดใช้งาน: ${req.body.isEnabled ? 'ใช่' : 'ไม่'}`);
    notifyAll('data_updated', { message: `🪟 อัปเดตป๊อปอัปหน้าเว็บ` }, `🪟 <b>อัปเดตการตั้งค่าป๊อปอัป</b>\nสถานะ: ${req.body.isEnabled ? 'เปิด' : 'ปิด'}\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
    res.json({ status: 'success', message: 'บันทึกป๊อปอัปสำเร็จ' });
});

app.get('/api/web-settings', async (req, res) => {
    const doc = await AppData.findOne({ key: 'webSettings' });
    res.json({ status: 'success', data: doc ? doc.value : { themeColor: "#0ea5e9", banners: [] } });
});

app.post('/api/admin/web-settings', checkAuth, requirePermission('web'), async (req, res) => {
    await AppData.updateOne({ key: 'webSettings' }, { value: req.body }, { upsert: true });
    const { ip } = getReqMeta(req);
    logActivity(req, '🎨 ตั้งค่าหน้าเว็บ', 'webSettings', `อัปเดตธีม/แบนเนอร์`);
    notifyAll('data_updated', { message: '🎨 มีการอัปเดตหน้าตาเว็บไซต์' }, `🎨 <b>อัปเดตหน้าตาเว็บไซต์</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
    res.json({ status: 'success', message: 'บันทึกสำเร็จ' });
});

app.get('/api/results', async (req, res) => {
    const doc = await AppData.findOne({ key: 'lottoResults' });
    res.json({ status: 'success', data: doc ? doc.value : [] });
});

app.post('/api/admin/results', checkAuth, requirePermission('result'), async (req, res) => {
    let doc = await AppData.findOne({ key: 'lottoResults' });
    let arr = doc ? doc.value : [];
    const index = arr.findIndex(item => item.category === req.body.category);
    if (index !== -1) arr[index] = req.body;
    else arr.push(req.body);
    await AppData.updateOne({ key: 'lottoResults' }, { value: arr }, { upsert: true });
    const { ip } = getReqMeta(req);
    logActivity(req, '📢 บันทึกผลหวย', req.body.category || 'ทั่วไป', `อัปเดตผลรางวัล`);
    notifyAll('data_updated', { message: `📢 อัปเดตผลรางวัล ${req.body.category || ''}` }, `📢 <b>บันทึกผลหวย</b>\nหมวด: <b>${req.body.category || '-'}</b>\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
    res.json({ status: 'success', message: 'บันทึกผลสำเร็จ' });
});

app.post('/api/archive', checkAuth, requirePermission('ticket'), async (req, res) => {
    const count = await Bill.countDocuments();
    await Bill.deleteMany({});
    const { ip } = getReqMeta(req);
    logActivity(req, '📦 ตัดรอบบิล', 'bills', `ลบ ${count} บิล`);
    notifyAll('data_updated', { message: `📦 ตัดรอบบิลเรียบร้อย (${count} บิล)` }, `🚨 <b>ตัดรอบบิลเรียบร้อยแล้ว</b>\nจำนวนบิลที่ล้าง: ${count} บิล\nโดย: ${req.user.name}\nIP: <code>${ip}</code>`);
    res.json({ status: 'success', message: 'ตัดรอบบิลเรียบร้อยแล้ว' });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 [MongoDB Production] Server เปิดรันอยู่ที่พอร์ต ${PORT}`);
});
