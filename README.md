# payoo-nextjs
Integrate Payoo Payment Gateway with Next.js (App Router). Includes signature verification, IPN webhook handling, and TypeScript support.

# 💳 Payoo Payment Integration with Next.js (App Router)

[![Next.js](https://shields.io)](https://nextjs.org)
[![TypeScript](https://shields.io)](https://typescriptlang.org)
[![License: MIT](https://shields.io)](https://opensource.org)

> **EN:** A production-ready Next.js starter template for integrating the Payoo Payment Gateway. Includes checksum signature generation, IPN webhook handling, and full TypeScript support.
> 
> **VI:** Bộ mã nguồn chuẩn tích hợp cổng thanh toán Payoo cho Next.js (App Router). Hỗ trợ tạo chữ ký bảo mật (checksum), xử lý Webhook/IPN tự động và đầy đủ định kiểu TypeScript.

---

## ✨ Features / Tính năng nổi bật

- [x] **Create Payment URL / Tạo link thanh toán:** Generate secure Payoo checkout URLs via Next.js Server Actions / API Routes.
- [x] **Signature Verification / Xác thực chữ ký số:** Built-in SHA256/SHA512 checksum generator & validator to prevent payload tampering.
- [x] **IPN Webhook Handler / Xử lý IPN ngầm:** Dedicated API endpoint (`/api/payoo/ipn`) to reliably update order status in the background.
- [x] **Return URL Handling / Trang kết quả:** Clean UI handling payment success, cancellation, and failure states.
- [x] **Type-Safe / Chuẩn TypeScript:** Strictly typed request/response payloads for Payoo APIs.

---

## 🔄 Payment Flow / Luồng hoạt động

```mermaid
sequenceDiagram
    actor User as Khách hàng (Client)
    participant Next as Next.js Server
    participant Payoo as Payoo Gateway

    User->>Next: 1. Nhấn Thanh toán (Checkout)
    Next->>Next: 2. Tạo Order & Checksum Signature
    Next-->>User: 3. Trả về Payoo Checkout URL
    User->>Payoo: 4. Thực hiện thanh toán trên Payoo
    Payoo-->>User: 5. Redirect về Return URL (Hiển thị UI)
    Payoo->>Next: 6. Bắn Webhook (IPN) cập nhật trạng thái đơn hàng
    Next-->>Payoo: 7. Phản hồi xác nhận đã nhận IPN (HTTP 200)
```

---

## 🚀 Quick Start / Hướng dẫn cài đặt

### 1. Clone & Install / Tải mã nguồn và cài đặt thư viện

```bash
git clone https://github.com
cd payoo-nextjs
npm install
# or / hoặc: pnpm install / yarn install
```

### 2. Environment Variables / Cấu hình biến môi trường

Copy `.env.example` to `.env.local` and fill in your Payoo Sandbox credentials:
*(Tạo file `.env.local` từ `.env.example` và điền thông tin tài khoản Sandbox được Payoo cung cấp)*

```env
# Payoo Sandbox / Production Credentials
PAYOO_SHOP_ID=your_shop_id
PAYOO_SECRET_KEY=your_secret_key
PAYOO_API_URL=https://payoo.vn # Sandbox URL

# App URLs
NEXT_PUBLIC_APP_URL=http://localhost:3000
PAYOO_RETURN_URL=http://localhost:3000/checkout/result
PAYOO_NOTIFY_URL=https://ngrok-free.app
```

### 3. Run Development Server / Chạy môi trường Dev

```bash
npm run dev
```

> **💡 Pro-tip for testing IPN locally / Mẹo test Webhook ở Localhost:**
> Payoo servers cannot send IPN requests directly to `localhost`. Use **ngrok** or **Cloudflare Tunnel** to expose your local server:
> *(Server Payoo không thể gọi trực tiếp về `localhost`. Hãy dùng **ngrok** để tạo domain public trỏ về cổng 3000 và cập nhật vào biến `PAYOO_NOTIFY_URL`)*
> ```bash
> ngrok http 3000
> ```

---

## 📂 Project Structure / Cấu trúc thư mục

```text
src/
├── app/
│   ├── api/
│   │   └── payoo/
│   │       ├── create/route.ts    # API tạo đơn hàng & lấy link thanh toán
│   │       └── ipn/route.ts       # Webhook nhận kết quả thanh toán ngầm từ Payoo
│   └── checkout/
│       ├── page.tsx               # Trang giỏ hàng / thanh toán mẫu
│       └── result/page.tsx        # Trang hiển thị kết quả (Return URL)
├── lib/
│   └── payoo.ts                   # Core logic: tạo XML/JSON payload, hàm mã hóa Checksum
└── types/
    └── payoo.d.ts                 # TypeScript interfaces cho Payoo
```

---

## ⚠️ Common Pitfalls / Lưu ý thực tế khi tích hợp

1. **Checksum String Order (Thứ tự chuỗi mã hóa):** 
   - **EN:** Payoo strictly validates the exact order of fields when hashing the checksum. Do not alter the concatenation sequence in `src/lib/payoo.ts`.
   - **VI:** Payoo kiểm tra rất chặt thứ tự nối các trường dữ liệu trước khi băm (hash) chữ ký. Tránh tự ý đảo thứ tự các biến trong hàm tạo checksum.
2. **IPN vs Return URL (Phân biệt IPN và Return URL):**
   - **EN:** Always update your database order status inside the **IPN handler**, never rely solely on the Return URL (users might close their browser before redirecting).
   - **VI:** Luôn cập nhật trạng thái đơn hàng vào Database ở **API IPN**, tuyệt đối không chỉ dựa vào Return URL (vì khách có thể tắt trình duyệt ngay sau khi quét QR xong).
3. **IPN Response Format (Phản hồi cho IPN):**
   - **EN:** Ensure your IPN endpoint returns the exact acknowledgment string/status required by Payoo; otherwise, Payoo will retry sending the webhook multiple times.
   - **VI:** Đảm bảo API IPN trả về đúng định dạng phản hồi mà Payoo quy định, nếu không hệ thống Payoo sẽ coi là lỗi và bắn lại webhook liên tục.

---

## 🤝 Contributing / Đóng góp

Contributions, issues, and feature requests are welcome! Feel free to check the [issues page](https://github.com).
*(Mọi đóng góp, báo lỗi hoặc đề xuất tính năng đều được hoan nghênh. Hãy tạo Pull Request hoặc mở Issue nếu bạn gặp vấn đề khi tích hợp!)*

## 📝 License

Distributed under the MIT License. See `LICENSE` for more information.
