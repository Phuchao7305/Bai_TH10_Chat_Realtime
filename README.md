# ZaloChat — Ứng dụng Chat Realtime

## Cài đặt
```bash
npm install
npm start
# Mở http://localhost:3000
```

## Biến môi trường
- `PORT`: cổng chạy server (mặc định `3000`)
- `FRONTEND_ORIGIN`: domain frontend cho Socket.IO CORS (mặc định `*`)
- `MONGODB_URI`: chuỗi kết nối MongoDB Atlas (khuyên dùng khi deploy)
- `MONGO_DB_NAME`: tên database MongoDB (mặc định `zalo_app`)

## Deploy Render (khuyên dùng)
1. Push source code lên GitHub.
2. Vào [Render](https://render.com) -> New -> Web Service.
3. Chọn repo và cấu hình:
   - Build Command: `npm install`
   - Start Command: `npm start`
4. Thêm Environment Variables:
   - `MONGODB_URI=<chuỗi Mongo Atlas>`
   - `MONGO_DB_NAME=zalo_app`
   - `FRONTEND_ORIGIN=<url render của bạn>`
5. Deploy.

Lưu ý: nếu không cấu hình MongoDB, app vẫn chạy bằng file local nhưng dữ liệu có thể mất sau khi service restart.

## Tính năng
- Chat cá nhân & nhóm realtime
- Gửi ảnh, video (kéo thả, paste, click)
- Emoji picker 8 danh mục
- Tạo nhóm, thêm thành viên
- React tin nhắn (❤️ 😂 😮 😢 😡 👍)
- Chỉ báo đang gõ (typing indicator)
- Thông báo toast
- Lịch sử tin nhắn
- Tìm kiếm cuộc trò chuyện
- Giao diện Zalo

## Công nghệ
- Node.js + Express + Socket.IO + Multer
