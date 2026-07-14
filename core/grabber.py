# -*- coding: utf-8 -*-
"""正方教务系统通用选课脚本（Scrapling 异步版）。"""

import asyncio
import json
import logging
import os
import re
import sys
import time
from urllib.parse import urlsplit

import ddddocr
from scrapling.fetchers import FetcherSession


logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("ZFGrabber")
scrapling_logger = logging.getLogger("scrapling")
scrapling_logger.setLevel(logging.WARNING)
scrapling_logger.propagate = False


DEFAULT_CONFIG = {
    "base_url": "",
    "username": "",
    "password": "",
    "xkxnm": "",
    "xkxqm": "12",
    "retry_delay": 1.0,
    "verify_ssl": True,
    "impersonate": "chrome",
    "tasks": [],
}


class ZhengfangGrabber:
    """使用 Scrapling 会话完成登录、解析和并发选课。"""

    COURSE_TYPE_CODES = {"tongshi": "10", "tiyu": "15"}
    LOGIN_PATH = "/jwglxt/xtgl/login_slogin.html"
    COURSE_INDEX_PATH = "/jwglxt/xsxk/zzxkyzb_cxZzxkYzbIndex.html"
    COURSE_QUERY_PATH = "/jwglxt/xsxk/zzxkyzbjk_cxJxbWithKchZzxkYzb.html"
    COURSE_SELECT_PATH = "/jwglxt/xsxk/zzxkyzbjk_xkBcZyZzxkYzb.html"

    def __init__(self, config):
        self.config = {**DEFAULT_CONFIG, **config}
        self.base_url = str(self.config["base_url"]).rstrip("/")
        self.username = str(self.config["username"])
        self.password = str(self.config["password"])
        self.xkxnm = str(self.config["xkxnm"])
        self.xkxqm = str(self.config["xkxqm"])
        self.retry_delay = max(float(self.config.get("retry_delay", 1.0)), 0.1)
        self.verify_ssl = bool(self.config.get("verify_ssl", True))
        self.impersonate = str(self.config.get("impersonate", "chrome"))
        self.tasks = list(self.config.get("tasks", []))
        self.year = self.username[:4] if len(self.username) >= 4 else "2024"

        self.session = None
        self.controls = {}
        self.ocr = ddddocr.DdddOcr(show_ad=False)
        self.auth_lock = asyncio.Lock()
        self.control_lock = asyncio.Lock()
        self.state_lock = asyncio.Lock()
        self.success_count = 0

    def validate_config(self):
        """在发起网络请求前检查最基本的配置。"""
        missing = [
            key
            for key in ("base_url", "username", "password", "xkxnm")
            if not str(self.config.get(key, "")).strip()
        ]
        if missing:
            raise ValueError(f"配置项不能为空: {', '.join(missing)}")

        parsed = urlsplit(self.base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("base_url 必须是完整的 http:// 或 https:// 地址")
        if not self.tasks:
            raise ValueError("tasks 中至少需要配置一门课程")

        for index, task in enumerate(self.tasks, start=1):
            task_type = task.get("type", "tongshi")
            if task_type not in self.COURSE_TYPE_CODES:
                raise ValueError(f"第 {index} 个任务的 type 无效: {task_type}")
            if not str(task.get("kch_id", "")).strip():
                raise ValueError(f"第 {index} 个任务缺少 kch_id")

    def url(self, path):
        return f"{self.base_url}{path}"

    def request_headers(self, referer=None):
        """由 Scrapling 生成浏览器头，仅补充正方系统需要的来源信息。"""
        return {
            "Origin": self.base_url,
            "Referer": referer or self.url(self.LOGIN_PATH),
        }

    @staticmethod
    def extract_csrf_token(page):
        """使用 Scrapling 选择器定位 token，并允许后续页面改版时自适应。"""
        nodes = page.css("input#csrftoken", auto_save=True)
        if not nodes:
            nodes = page.css("input#csrftoken", adaptive=True)
        if not nodes:
            nodes = page.css('input[name="csrftoken"]', auto_save=True)
        return nodes[0].attrib.get("value") if nodes else None

    @staticmethod
    def extract_course_controls(page):
        """从事件属性和脚本中提取 kklxdm -> xkkz_id 映射。"""
        snippets = page.css('[onclick*="queryCourse"]::attr(onclick)').getall()
        snippets.extend(page.css("script::text").getall())
        source = "\n".join(snippets)
        pattern = re.compile(
            r"queryCourse\(\s*this\s*,\s*\(\s*['\"]([^'\"]+)['\"]\s*,"
            r"\s*['\"]([^'\"]+)['\"]\s*\)"
        )
        return {course_type: control_id for course_type, control_id in pattern.findall(source)}

    @staticmethod
    def class_matches(course, task):
        teacher = str(task.get("teacher", ""))
        class_time = str(task.get("sksj", ""))
        location = str(task.get("jxdd", ""))
        teacher_value = str(course.get("jsxx", "") or "")
        time_value = str(course.get("sksj", "") or "")
        location_value = str(course.get("jxdd", "") or "")
        return (
            (not teacher or teacher in teacher_value)
            and (not class_time or class_time == time_value)
            and (not location or location == location_value)
        )

    async def login(self):
        """在同一个 Scrapling 会话中完成验证码登录并保留 Cookie。"""
        async with self.auth_lock:
            logger.info("开始尝试登录正方教务系统…")
            while True:
                try:
                    login_url = self.url(self.LOGIN_PATH)
                    page = await self.session.get(
                        login_url,
                        params={"time": int(time.time() * 1000)},
                        headers=self.request_headers(),
                    )
                    csrftoken = self.extract_csrf_token(page)
                    if not csrftoken:
                        logger.warning("登录页未找到 csrftoken，稍后重试")
                        await asyncio.sleep(self.retry_delay)
                        continue

                    captcha = await self.session.get(
                        self.url("/jwglxt/kaptcha"),
                        params={"time": int(time.time() * 1000)},
                        headers=self.request_headers(login_url),
                    )
                    captcha_code = await asyncio.to_thread(
                        self.ocr.classification, captcha.body
                    )

                    response = await self.session.post(
                        login_url,
                        params={"time": int(time.time() * 1000)},
                        data={
                            "csrftoken": csrftoken,
                            "language": "zh_CN",
                            "yhm": self.username,
                            "mm": self.password,
                            "yzm": captcha_code,
                        },
                        headers=self.request_headers(login_url),
                        follow_redirects=False,
                    )

                    if response.status in {301, 302, 303, 307, 308}:
                        logger.info("用户 %s 登录成功", self.username)
                        return

                    logger.warning("登录失败或验证码错误，稍后重试")
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.error("登录异常: %s，稍后重试", exc)
                await asyncio.sleep(self.retry_delay)

    async def fetch_course_controls(self):
        """解析通识课和体育课的选课控制 ID。"""
        async with self.control_lock:
            logger.info("正在获取选课控制 ID…")
            while True:
                try:
                    referer = self.url(
                        f"/jwglxt/xtgl/index_initMenu.html?jsdm=&_t={int(time.time() * 1000)}"
                    )
                    page = await self.session.get(
                        self.url(self.COURSE_INDEX_PATH),
                        params={"gnmkdm": "N253512", "layout": "default"},
                        headers=self.request_headers(referer),
                    )
                    controls = self.extract_course_controls(page)
                    if controls:
                        self.controls = controls
                        logger.info("选课控制解析完成: %s", controls)
                        return

                    logger.warning("未找到选课控制 ID，可能未到选课时间或登录已过期")
                    await self.login()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.error("解析选课控制 ID 异常: %s", exc)
                await asyncio.sleep(self.retry_delay)

    async def query_classes(self, kklxdm, kch_id, xkkz_id):
        try:
            response = await self.session.post(
                self.url(self.COURSE_QUERY_PATH),
                params={"gnmkdm": "N253512"},
                data={
                    "bklx_id": "0",
                    "njdm_id": self.year,
                    "xkxnm": self.xkxnm,
                    "xkxqm": self.xkxqm,
                    "kklxdm": kklxdm,
                    "kch_id": kch_id,
                    "xkkz_id": xkkz_id,
                },
                headers=self.request_headers(self.url(self.COURSE_INDEX_PATH)),
                timeout=5,
            )
            payload = response.json()
            return payload if isinstance(payload, list) else None
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("查询教学班异常: %s", exc)
            return None

    async def select_class(self, jxb_ids, kch_id):
        try:
            response = await self.session.post(
                self.url(self.COURSE_SELECT_PATH),
                params={"gnmkdm": "N253512"},
                data={"jxb_ids": jxb_ids, "kch_id": kch_id, "qz": 0},
                headers=self.request_headers(self.url(self.COURSE_INDEX_PATH)),
                timeout=5,
            )
            try:
                payload = response.json()
                if isinstance(payload, dict):
                    return str(payload.get("flag", "")) == "1", payload
            except Exception:
                pass
            text = response.text or ""
            return '"flag":"1"' in text.replace(" ", ""), text
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("提交选课请求异常: %s", exc)
            return False, ""

    async def run_task(self, task, index):
        task_type = task.get("type", "tongshi")
        kch_id = str(task["kch_id"])
        type_name = "通识课" if task_type == "tongshi" else "体育课"
        display_name = f"任务 {index} · {type_name} · {kch_id}"
        logger.info("[%s] 已启动", display_name)

        while True:
            kklxdm = self.COURSE_TYPE_CODES[task_type]
            xkkz_id = self.controls.get(kklxdm)
            if not xkkz_id:
                logger.warning("[%s] 未获取到控制 ID，重新解析", display_name)
                await self.fetch_course_controls()
                await asyncio.sleep(self.retry_delay)
                continue

            classes = await self.query_classes(kklxdm, kch_id, xkkz_id)
            if not classes:
                await asyncio.sleep(self.retry_delay)
                continue

            target = next(
                (course for course in classes if self.class_matches(course, task)),
                None,
            )
            if not target:
                logger.warning("[%s] 暂无符合过滤条件的教学班", display_name)
                await asyncio.sleep(self.retry_delay)
                continue

            jxb_ids = target.get("do_jxb_id")
            if not jxb_ids:
                logger.warning("[%s] 教学班缺少 do_jxb_id", display_name)
                await asyncio.sleep(self.retry_delay)
                continue

            success, result = await self.select_class(jxb_ids, kch_id)
            logger.info("[%s] 选课返回: %s", display_name, result)
            if success:
                logger.info(
                    "[%s] 选课成功！教师: %s，时间: %s，地点: %s",
                    display_name,
                    target.get("jsxx", ""),
                    target.get("sksj", ""),
                    target.get("jxdd", ""),
                )
                async with self.state_lock:
                    self.success_count += 1
                return

            await asyncio.sleep(self.retry_delay)

    async def start(self):
        self.validate_config()
        async with FetcherSession(
            impersonate=self.impersonate,
            stealthy_headers=True,
            verify=self.verify_ssl,
            follow_redirects=True,
            timeout=10,
            retries=2,
            retry_delay=self.retry_delay,
            selector_config={"adaptive": True},
        ) as session:
            self.session = session
            await self.login()
            await self.fetch_course_controls()

            logger.info("异步并发任务开始，任务总数: %s", len(self.tasks))
            await asyncio.gather(
                *(
                    self.run_task(task, index)
                    for index, task in enumerate(self.tasks, start=1)
                )
            )
            logger.info(
                "任务执行结束。成功数量: %s/%s",
                self.success_count,
                len(self.tasks),
            )
        self.session = None


def load_config(config_path):
    if not os.path.exists(config_path):
        with open(config_path, "w", encoding="utf-8") as file:
            json.dump(DEFAULT_CONFIG, file, indent=4, ensure_ascii=False)
        raise FileNotFoundError(f"已生成默认配置，请填写后重试: {config_path}")

    with open(config_path, "r", encoding="utf-8") as file:
        return json.load(file)


def main():
    config_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
    try:
        config = load_config(config_path)
        logger.info("已加载配置文件: %s", config_path)
        asyncio.run(ZhengfangGrabber(config).start())
    except KeyboardInterrupt:
        logger.info("用户已停止任务")
    except Exception as exc:
        logger.error("程序退出: %s", exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
