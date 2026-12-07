# SuperSVG trên CPU

`server.py` phục vụ giao diện `/cpu/` và API theo từng lượt. Bản thử dùng Python 3.12, PyTorch 2.5.1 CPU, torchvision 0.20.1 CPU, timm 0.9.16, Pillow, OpenCV, scikit-image, lpips và diffvg dựng với `DIFFVG_CUDA=OFF`. Môi trường Python phải import được `pydiffvg` trước khi khởi động. Mã SuperSVG và bộ trọng số được đặt riêng trong thư mục đã cấp quyền sử dụng.

```sh
python supersvg/server.py --engine-dir /path/to/SuperSVG
```

Khi đặt worker sau cổng HTTPS, đặt cùng một `SUPERSVG_WORKER_TOKEN` ở worker và Vercel, rồi cấu hình `SUPERSVG_WORKER_URL` và một `SUPERSVG_ACCESS_KEY` riêng cho người dùng ở Vercel. Worker mặc định nghe ở loopback. Nếu reverse proxy ở máy khác, dùng `--host` và đặt token dài ít nhất 32 ký tự. Trang thử nằm ở `/cpu/`.

API nhận PNG, JPEG hoặc WebP tối đa 4 MB. Máy chạy mỗi lần một ảnh, giữ kết quả gần nhất trong bộ nhớ và kết thúc tác vụ sau 5 phút. Với ảnh không vuông, worker dùng nền trắng và đặt ảnh giữa một khung vuông để giữ tỷ lệ.
