"""在本机打开钢琴练习网站：python serve.py（或双击 start.bat），然后访问 http://127.0.0.1:8767/"""
import http.server
import os
import sys
import webbrowser

PORT = 8767
ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    # Windows 注册表可能把 .js 标成纯文本，浏览器会拒绝运行，因此在这里固定类型
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.wasm': 'application/wasm',
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')  # 修改代码后刷新即生效
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(http.server.ThreadingHTTPServer):
    allow_reuse_address = False  # 避免 Windows 上重复启动两个服务


if __name__ == '__main__':
    url = f'http://127.0.0.1:{PORT}/'
    try:
        server = Server(('127.0.0.1', PORT), Handler)
    except OSError:
        print(f'端口 {PORT} 已被占用，网站可能已经在运行：{url}')
        if '--open' in sys.argv:
            webbrowser.open(url)
        sys.exit(1)
    print(f'网站已启动：{url}\n使用期间请不要关闭此窗口。')
    if '--open' in sys.argv:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
