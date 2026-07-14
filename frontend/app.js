/* ZF-Grabber GitHub-style configuration generator */
'use strict';

const GRABBER_PYTHON_TEMPLATE = "# -*- coding: utf-8 -*-\n\"\"\"正方教务系统通用选课脚本（Scrapling 异步版）。\"\"\"\n\nimport asyncio\nimport json\nimport logging\nimport os\nimport re\nimport sys\nimport time\nfrom urllib.parse import urlsplit\n\nimport ddddocr\nfrom scrapling.fetchers import FetcherSession\n\n\nlogging.basicConfig(\n    level=logging.INFO,\n    format=\"[%(asctime)s] %(name)s: %(message)s\",\n    datefmt=\"%H:%M:%S\",\n)\nlogger = logging.getLogger(\"ZFGrabber\")\nscrapling_logger = logging.getLogger(\"scrapling\")\nscrapling_logger.setLevel(logging.WARNING)\nscrapling_logger.propagate = False\n\n\nDEFAULT_CONFIG = {\n    \"base_url\": \"\",\n    \"username\": \"\",\n    \"password\": \"\",\n    \"xkxnm\": \"\",\n    \"xkxqm\": \"12\",\n    \"retry_delay\": 1.0,\n    \"verify_ssl\": True,\n    \"impersonate\": \"chrome\",\n    \"tasks\": [],\n}\n\n\nclass ZhengfangGrabber:\n    \"\"\"使用 Scrapling 会话完成登录、解析和并发选课。\"\"\"\n\n    COURSE_TYPE_CODES = {\"tongshi\": \"10\", \"tiyu\": \"15\"}\n    LOGIN_PATH = \"/jwglxt/xtgl/login_slogin.html\"\n    COURSE_INDEX_PATH = \"/jwglxt/xsxk/zzxkyzb_cxZzxkYzbIndex.html\"\n    COURSE_QUERY_PATH = \"/jwglxt/xsxk/zzxkyzbjk_cxJxbWithKchZzxkYzb.html\"\n    COURSE_SELECT_PATH = \"/jwglxt/xsxk/zzxkyzbjk_xkBcZyZzxkYzb.html\"\n\n    def __init__(self, config):\n        self.config = {**DEFAULT_CONFIG, **config}\n        self.base_url = str(self.config[\"base_url\"]).rstrip(\"/\")\n        self.username = str(self.config[\"username\"])\n        self.password = str(self.config[\"password\"])\n        self.xkxnm = str(self.config[\"xkxnm\"])\n        self.xkxqm = str(self.config[\"xkxqm\"])\n        self.retry_delay = max(float(self.config.get(\"retry_delay\", 1.0)), 0.1)\n        self.verify_ssl = bool(self.config.get(\"verify_ssl\", True))\n        self.impersonate = str(self.config.get(\"impersonate\", \"chrome\"))\n        self.tasks = list(self.config.get(\"tasks\", []))\n        self.year = self.username[:4] if len(self.username) >= 4 else \"2024\"\n\n        self.session = None\n        self.controls = {}\n        self.ocr = ddddocr.DdddOcr(show_ad=False)\n        self.auth_lock = asyncio.Lock()\n        self.control_lock = asyncio.Lock()\n        self.state_lock = asyncio.Lock()\n        self.success_count = 0\n\n    def validate_config(self):\n        \"\"\"在发起网络请求前检查最基本的配置。\"\"\"\n        missing = [\n            key\n            for key in (\"base_url\", \"username\", \"password\", \"xkxnm\")\n            if not str(self.config.get(key, \"\")).strip()\n        ]\n        if missing:\n            raise ValueError(f\"配置项不能为空: {', '.join(missing)}\")\n\n        parsed = urlsplit(self.base_url)\n        if parsed.scheme not in {\"http\", \"https\"} or not parsed.netloc:\n            raise ValueError(\"base_url 必须是完整的 http:// 或 https:// 地址\")\n        if not self.tasks:\n            raise ValueError(\"tasks 中至少需要配置一门课程\")\n\n        for index, task in enumerate(self.tasks, start=1):\n            task_type = task.get(\"type\", \"tongshi\")\n            if task_type not in self.COURSE_TYPE_CODES:\n                raise ValueError(f\"第 {index} 个任务的 type 无效: {task_type}\")\n            if not str(task.get(\"kch_id\", \"\")).strip():\n                raise ValueError(f\"第 {index} 个任务缺少 kch_id\")\n\n    def url(self, path):\n        return f\"{self.base_url}{path}\"\n\n    def request_headers(self, referer=None):\n        \"\"\"由 Scrapling 生成浏览器头，仅补充正方系统需要的来源信息。\"\"\"\n        return {\n            \"Origin\": self.base_url,\n            \"Referer\": referer or self.url(self.LOGIN_PATH),\n        }\n\n    @staticmethod\n    def extract_csrf_token(page):\n        \"\"\"使用 Scrapling 选择器定位 token，并允许后续页面改版时自适应。\"\"\"\n        nodes = page.css(\"input#csrftoken\", auto_save=True)\n        if not nodes:\n            nodes = page.css(\"input#csrftoken\", adaptive=True)\n        if not nodes:\n            nodes = page.css('input[name=\"csrftoken\"]', auto_save=True)\n        return nodes[0].attrib.get(\"value\") if nodes else None\n\n    @staticmethod\n    def extract_course_controls(page):\n        \"\"\"从事件属性和脚本中提取 kklxdm -> xkkz_id 映射。\"\"\"\n        snippets = page.css('[onclick*=\"queryCourse\"]::attr(onclick)').getall()\n        snippets.extend(page.css(\"script::text\").getall())\n        source = \"\\n\".join(snippets)\n        pattern = re.compile(\n            r\"queryCourse\\(\\s*this\\s*,\\s*\\(\\s*['\\\"]([^'\\\"]+)['\\\"]\\s*,\"\n            r\"\\s*['\\\"]([^'\\\"]+)['\\\"]\\s*\\)\"\n        )\n        return {course_type: control_id for course_type, control_id in pattern.findall(source)}\n\n    @staticmethod\n    def class_matches(course, task):\n        teacher = str(task.get(\"teacher\", \"\"))\n        class_time = str(task.get(\"sksj\", \"\"))\n        location = str(task.get(\"jxdd\", \"\"))\n        teacher_value = str(course.get(\"jsxx\", \"\") or \"\")\n        time_value = str(course.get(\"sksj\", \"\") or \"\")\n        location_value = str(course.get(\"jxdd\", \"\") or \"\")\n        return (\n            (not teacher or teacher in teacher_value)\n            and (not class_time or class_time == time_value)\n            and (not location or location == location_value)\n        )\n\n    async def login(self):\n        \"\"\"在同一个 Scrapling 会话中完成验证码登录并保留 Cookie。\"\"\"\n        async with self.auth_lock:\n            logger.info(\"开始尝试登录正方教务系统…\")\n            while True:\n                try:\n                    login_url = self.url(self.LOGIN_PATH)\n                    page = await self.session.get(\n                        login_url,\n                        params={\"time\": int(time.time() * 1000)},\n                        headers=self.request_headers(),\n                    )\n                    csrftoken = self.extract_csrf_token(page)\n                    if not csrftoken:\n                        logger.warning(\"登录页未找到 csrftoken，稍后重试\")\n                        await asyncio.sleep(self.retry_delay)\n                        continue\n\n                    captcha = await self.session.get(\n                        self.url(\"/jwglxt/kaptcha\"),\n                        params={\"time\": int(time.time() * 1000)},\n                        headers=self.request_headers(login_url),\n                    )\n                    captcha_code = await asyncio.to_thread(\n                        self.ocr.classification, captcha.body\n                    )\n\n                    response = await self.session.post(\n                        login_url,\n                        params={\"time\": int(time.time() * 1000)},\n                        data={\n                            \"csrftoken\": csrftoken,\n                            \"language\": \"zh_CN\",\n                            \"yhm\": self.username,\n                            \"mm\": self.password,\n                            \"yzm\": captcha_code,\n                        },\n                        headers=self.request_headers(login_url),\n                        follow_redirects=False,\n                    )\n\n                    if response.status in {301, 302, 303, 307, 308}:\n                        logger.info(\"用户 %s 登录成功\", self.username)\n                        return\n\n                    logger.warning(\"登录失败或验证码错误，稍后重试\")\n                except asyncio.CancelledError:\n                    raise\n                except Exception as exc:\n                    logger.error(\"登录异常: %s，稍后重试\", exc)\n                await asyncio.sleep(self.retry_delay)\n\n    async def fetch_course_controls(self):\n        \"\"\"解析通识课和体育课的选课控制 ID。\"\"\"\n        async with self.control_lock:\n            logger.info(\"正在获取选课控制 ID…\")\n            while True:\n                try:\n                    referer = self.url(\n                        f\"/jwglxt/xtgl/index_initMenu.html?jsdm=&_t={int(time.time() * 1000)}\"\n                    )\n                    page = await self.session.get(\n                        self.url(self.COURSE_INDEX_PATH),\n                        params={\"gnmkdm\": \"N253512\", \"layout\": \"default\"},\n                        headers=self.request_headers(referer),\n                    )\n                    controls = self.extract_course_controls(page)\n                    if controls:\n                        self.controls = controls\n                        logger.info(\"选课控制解析完成: %s\", controls)\n                        return\n\n                    logger.warning(\"未找到选课控制 ID，可能未到选课时间或登录已过期\")\n                    await self.login()\n                except asyncio.CancelledError:\n                    raise\n                except Exception as exc:\n                    logger.error(\"解析选课控制 ID 异常: %s\", exc)\n                await asyncio.sleep(self.retry_delay)\n\n    async def query_classes(self, kklxdm, kch_id, xkkz_id):\n        try:\n            response = await self.session.post(\n                self.url(self.COURSE_QUERY_PATH),\n                params={\"gnmkdm\": \"N253512\"},\n                data={\n                    \"bklx_id\": \"0\",\n                    \"njdm_id\": self.year,\n                    \"xkxnm\": self.xkxnm,\n                    \"xkxqm\": self.xkxqm,\n                    \"kklxdm\": kklxdm,\n                    \"kch_id\": kch_id,\n                    \"xkkz_id\": xkkz_id,\n                },\n                headers=self.request_headers(self.url(self.COURSE_INDEX_PATH)),\n                timeout=5,\n            )\n            payload = response.json()\n            return payload if isinstance(payload, list) else None\n        except asyncio.CancelledError:\n            raise\n        except Exception as exc:\n            logger.debug(\"查询教学班异常: %s\", exc)\n            return None\n\n    async def select_class(self, jxb_ids, kch_id):\n        try:\n            response = await self.session.post(\n                self.url(self.COURSE_SELECT_PATH),\n                params={\"gnmkdm\": \"N253512\"},\n                data={\"jxb_ids\": jxb_ids, \"kch_id\": kch_id, \"qz\": 0},\n                headers=self.request_headers(self.url(self.COURSE_INDEX_PATH)),\n                timeout=5,\n            )\n            try:\n                payload = response.json()\n                if isinstance(payload, dict):\n                    return str(payload.get(\"flag\", \"\")) == \"1\", payload\n            except Exception:\n                pass\n            text = response.text or \"\"\n            return '\"flag\":\"1\"' in text.replace(\" \", \"\"), text\n        except asyncio.CancelledError:\n            raise\n        except Exception as exc:\n            logger.debug(\"提交选课请求异常: %s\", exc)\n            return False, \"\"\n\n    async def run_task(self, task, index):\n        task_type = task.get(\"type\", \"tongshi\")\n        kch_id = str(task[\"kch_id\"])\n        type_name = \"通识课\" if task_type == \"tongshi\" else \"体育课\"\n        display_name = f\"任务 {index} · {type_name} · {kch_id}\"\n        logger.info(\"[%s] 已启动\", display_name)\n\n        while True:\n            kklxdm = self.COURSE_TYPE_CODES[task_type]\n            xkkz_id = self.controls.get(kklxdm)\n            if not xkkz_id:\n                logger.warning(\"[%s] 未获取到控制 ID，重新解析\", display_name)\n                await self.fetch_course_controls()\n                await asyncio.sleep(self.retry_delay)\n                continue\n\n            classes = await self.query_classes(kklxdm, kch_id, xkkz_id)\n            if not classes:\n                await asyncio.sleep(self.retry_delay)\n                continue\n\n            target = next(\n                (course for course in classes if self.class_matches(course, task)),\n                None,\n            )\n            if not target:\n                logger.warning(\"[%s] 暂无符合过滤条件的教学班\", display_name)\n                await asyncio.sleep(self.retry_delay)\n                continue\n\n            jxb_ids = target.get(\"do_jxb_id\")\n            if not jxb_ids:\n                logger.warning(\"[%s] 教学班缺少 do_jxb_id\", display_name)\n                await asyncio.sleep(self.retry_delay)\n                continue\n\n            success, result = await self.select_class(jxb_ids, kch_id)\n            logger.info(\"[%s] 选课返回: %s\", display_name, result)\n            if success:\n                logger.info(\n                    \"[%s] 选课成功！教师: %s，时间: %s，地点: %s\",\n                    display_name,\n                    target.get(\"jsxx\", \"\"),\n                    target.get(\"sksj\", \"\"),\n                    target.get(\"jxdd\", \"\"),\n                )\n                async with self.state_lock:\n                    self.success_count += 1\n                return\n\n            await asyncio.sleep(self.retry_delay)\n\n    async def start(self):\n        self.validate_config()\n        async with FetcherSession(\n            impersonate=self.impersonate,\n            stealthy_headers=True,\n            verify=self.verify_ssl,\n            follow_redirects=True,\n            timeout=10,\n            retries=2,\n            retry_delay=self.retry_delay,\n            selector_config={\"adaptive\": True},\n        ) as session:\n            self.session = session\n            await self.login()\n            await self.fetch_course_controls()\n\n            logger.info(\"异步并发任务开始，任务总数: %s\", len(self.tasks))\n            await asyncio.gather(\n                *(\n                    self.run_task(task, index)\n                    for index, task in enumerate(self.tasks, start=1)\n                )\n            )\n            logger.info(\n                \"任务执行结束。成功数量: %s/%s\",\n                self.success_count,\n                len(self.tasks),\n            )\n        self.session = None\n\n\ndef load_config(config_path):\n    if not os.path.exists(config_path):\n        with open(config_path, \"w\", encoding=\"utf-8\") as file:\n            json.dump(DEFAULT_CONFIG, file, indent=4, ensure_ascii=False)\n        raise FileNotFoundError(f\"已生成默认配置，请填写后重试: {config_path}\")\n\n    with open(config_path, \"r\", encoding=\"utf-8\") as file:\n        return json.load(file)\n\n\ndef main():\n    config_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), \"config.json\")\n    try:\n        config = load_config(config_path)\n        logger.info(\"已加载配置文件: %s\", config_path)\n        asyncio.run(ZhengfangGrabber(config).start())\n    except KeyboardInterrupt:\n        logger.info(\"用户已停止任务\")\n    except Exception as exc:\n        logger.error(\"程序退出: %s\", exc)\n        return 1\n    return 0\n\n\nif __name__ == \"__main__\":\n    sys.exit(main())";
const README_MARKDOWN_TEMPLATE = "# ZF-Grabber（Scrapling 异步版）\n\n这是由 ZF-Grabber 配置生成器导出的本地运行包。\n\n## 环境要求\n\n- Python 3.10+\n- 可访问目标教务系统的网络\n- 请确认使用行为符合学校规定\n\n## 安装\n\n```bash\npip install -r requirements.txt\n```\n\n## 配置\n\n检查同目录的 `config.json`：\n\n- `base_url`：只填写协议和域名，不包含 `/jwglxt`\n- `xkxnm` / `xkxqm`：学年和学期代码\n- `retry_delay`：请求失败后的等待秒数\n- `verify_ssl`：建议保持 `true`\n- `impersonate`：Scrapling 使用的浏览器 TLS 指纹\n- `tasks`：要并发处理的课程\n\n> `config.json` 包含登录凭证。请仅保存在可信设备上，不要提交到公开仓库。\n\n## 运行\n\n```bash\npython grabber.py\n```\n\n脚本使用 Scrapling `FetcherSession` 保持 Cookie 和连接池，通过 `asyncio` 并发执行课程任务，并使用 ddddocr 在本地识别普通图片验证码。\n\n## 兼容性\n\n默认登录与选课接口源于山东农业大学旧版正方教务系统。其他学校若使用滑块、短信验证、前端 RSA/AES 加密或定制接口，需要按实际系统适配。\n\n本项目仅供技术研究与合规使用。\n";
const REQUIREMENTS_TEXT = "scrapling[fetchers]>=0.4.6\nddddocr>=1.4.7\n";

const elements = {
    inputBaseUrl: document.getElementById('input-base-url'),
    inputUsername: document.getElementById('input-username'),
    inputPassword: document.getElementById('input-password'),
    inputXkxnm: document.getElementById('input-xkxnm'),
    inputXkxqm: document.getElementById('input-xkxqm'),
    inputRetryDelay: document.getElementById('input-retry-delay'),
    inputVerifySsl: document.getElementById('input-verify-ssl'),
    inputImpersonate: document.getElementById('input-impersonate'),
    tasksContainer: document.getElementById('tasks-container'),
    emptyState: document.getElementById('empty-state'),
    taskCount: document.getElementById('task-count'),
    configStatus: document.getElementById('config-status'),
    btnAddTask: document.getElementById('btn-add-task'),
    btnAddFirstTask: document.getElementById('btn-add-first-task'),
    btnCopyCode: document.getElementById('btn-copy-code'),
    btnDownloadFile: document.getElementById('btn-download-file'),
    btnDownloadAll: document.getElementById('btn-download-all'),
    codeConfigJson: document.getElementById('code-config-json'),
    codeGrabberPy: document.getElementById('code-grabber-py'),
    tabBtnConfig: document.getElementById('tab-btn-config'),
    tabBtnGrabber: document.getElementById('tab-btn-grabber'),
    tabBtnReadme: document.getElementById('tab-btn-readme')
};

let tasks = [];
let activeTab = 'tab-config';

function init() {
    registerEvents();
    renderTasks();
    updateCodePreviews();
}

function registerEvents() {
    [
        elements.inputBaseUrl,
        elements.inputUsername,
        elements.inputPassword,
        elements.inputXkxnm,
        elements.inputXkxqm,
        elements.inputRetryDelay,
        elements.inputVerifySsl,
        elements.inputImpersonate
    ].forEach(function (input) {
        input.addEventListener('input', updateCodePreviews);
        input.addEventListener('change', updateCodePreviews);
    });

    elements.btnAddTask.addEventListener('click', addTask);
    elements.btnAddFirstTask.addEventListener('click', addTask);

    [elements.tabBtnConfig, elements.tabBtnGrabber, elements.tabBtnReadme].forEach(function (button) {
        button.addEventListener('click', function () {
            switchTab(button.dataset.tab);
        });
    });

    elements.btnCopyCode.addEventListener('click', async function () {
        const text = activeTab === 'tab-config'
            ? elements.codeConfigJson.textContent
            : GRABBER_PYTHON_TEMPLATE;
        try {
            await copyText(text);
            flashIconButton(elements.btnCopyCode, 'fa-check');
        } catch (error) {
            window.alert('复制失败，请在预览区手动选择并复制。');
        }
    });

    elements.btnDownloadFile.addEventListener('click', function () {
        if (activeTab === 'tab-config') {
            downloadBlob(JSON.stringify(buildConfig(), null, 4), 'config.json', 'application/json');
        } else {
            downloadBlob(GRABBER_PYTHON_TEMPLATE, 'grabber.py', 'text/x-python');
        }
    });

    elements.btnDownloadAll.addEventListener('click', generateZip);
}

function switchTab(tabId) {
    activeTab = tabId;
    document.querySelectorAll('.tab-content').forEach(function (panel) {
        panel.classList.toggle('active', panel.id === tabId);
    });
    document.querySelectorAll('.tab-btn').forEach(function (button) {
        const selected = button.dataset.tab === tabId;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-selected', String(selected));
    });
    const showFileActions = tabId !== 'tab-readme';
    elements.btnCopyCode.hidden = !showFileActions;
    elements.btnDownloadFile.hidden = !showFileActions;
}

function escapeAttribute(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function renderTasks() {
    elements.tasksContainer.innerHTML = '';
    elements.emptyState.style.display = tasks.length === 0 ? 'flex' : 'none';
    elements.taskCount.textContent = String(tasks.length);

    tasks.forEach(function (task, index) {
        const taskElement = document.createElement('div');
        taskElement.className = 'task-item';
        taskElement.dataset.id = task.id;
        const prefix = 'course-' + task.id;

        taskElement.innerHTML = [
            '<div class="task-item-header">',
                '<span class="task-title"><i class="fa-solid fa-circle-check"></i> Course target #' + (index + 1) + '</span>',
                '<button type="button" class="btn-remove-task" aria-label="删除课程 ' + (index + 1) + '"><i class="fa-regular fa-trash-can"></i> Remove</button>',
            '</div>',
            '<div class="task-fields">',
                '<div class="form-group">',
                    '<label for="' + prefix + '-type">课程类别</label>',
                    '<select class="task-type" id="' + prefix + '-type">',
                        '<option value="tongshi"' + (task.type === 'tongshi' ? ' selected' : '') + '>通识课 (10)</option>',
                        '<option value="tiyu"' + (task.type === 'tiyu' ? ' selected' : '') + '>体育课 (15)</option>',
                    '</select>',
                '</div>',
                '<div class="form-group">',
                    '<label for="' + prefix + '-id">课程 ID <span class="required">*</span></label>',
                    '<input type="text" class="task-kch-id" id="' + prefix + '-id" placeholder="例如 XT108010" value="' + escapeAttribute(task.kch_id) + '">',
                '</div>',
                '<div class="filter-divider">Optional filters</div>',
                '<div class="form-group">',
                    '<label for="' + prefix + '-teacher">教师</label>',
                    '<input type="text" class="task-teacher" id="' + prefix + '-teacher" placeholder="包含匹配" value="' + escapeAttribute(task.teacher) + '">',
                '</div>',
                '<div class="form-group">',
                    '<label for="' + prefix + '-time">上课时间</label>',
                    '<input type="text" class="task-sksj" id="' + prefix + '-time" placeholder="完整时间字符串" value="' + escapeAttribute(task.sksj) + '">',
                '</div>',
                '<div class="form-group span-2">',
                    '<label for="' + prefix + '-location">上课地点</label>',
                    '<input type="text" class="task-jxdd" id="' + prefix + '-location" placeholder="完整地点字符串" value="' + escapeAttribute(task.jxdd) + '">',
                '</div>',
            '</div>'
        ].join('');

        taskElement.querySelector('.btn-remove-task').addEventListener('click', function () {
            removeTask(task.id);
        });
        taskElement.querySelectorAll('input, select').forEach(function (input) {
            input.addEventListener('input', syncTasksFromDom);
            input.addEventListener('change', syncTasksFromDom);
        });
        elements.tasksContainer.appendChild(taskElement);
    });

    updateCodePreviews();
}

function addTask() {
    tasks.push({
        id: 'task_' + Date.now() + '_' + (tasks.length + 1),
        type: 'tongshi',
        kch_id: '',
        teacher: '',
        sksj: '',
        jxdd: ''
    });
    renderTasks();
    const latest = elements.tasksContainer.lastElementChild;
    if (latest) {
        latest.querySelector('.task-kch-id').focus();
    }
}

function removeTask(taskId) {
    saveTasksState();
    tasks = tasks.filter(function (task) {
        return task.id !== taskId;
    });
    renderTasks();
}

function syncTasksFromDom() {
    saveTasksState();
    updateCodePreviews();
}

function saveTasksState() {
    tasks = Array.from(elements.tasksContainer.querySelectorAll('.task-item')).map(function (item) {
        return {
            id: item.dataset.id,
            type: item.querySelector('.task-type').value,
            kch_id: item.querySelector('.task-kch-id').value,
            teacher: item.querySelector('.task-teacher').value,
            sksj: item.querySelector('.task-sksj').value,
            jxdd: item.querySelector('.task-jxdd').value
        };
    });
}

function buildConfig() {
    return {
        base_url: elements.inputBaseUrl.value.trim().replace(/\/+$/, ''),
        username: elements.inputUsername.value.trim(),
        password: elements.inputPassword.value,
        xkxnm: elements.inputXkxnm.value.trim(),
        xkxqm: elements.inputXkxqm.value || '12',
        retry_delay: Math.max(parseFloat(elements.inputRetryDelay.value) || 1.0, 0.1),
        verify_ssl: elements.inputVerifySsl.checked,
        impersonate: elements.inputImpersonate.value || 'chrome',
        tasks: tasks.map(function (task) {
            return {
                type: task.type,
                kch_id: task.kch_id.trim(),
                teacher: task.teacher.trim(),
                sksj: task.sksj.trim(),
                jxdd: task.jxdd.trim()
            };
        })
    };
}

function validateConfig() {
    const config = buildConfig();
    const errors = [];
    let urlValid = false;

    try {
        const parsed = new URL(config.base_url);
        urlValid = (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            Boolean(parsed.host) &&
            !parsed.pathname.replace(/\/+$/, '').endsWith('/jwglxt');
    } catch (error) {
        urlValid = false;
    }

    if (!urlValid) errors.push('请输入不含 /jwglxt 的完整教务系统地址');
    if (!config.username) errors.push('请填写学号或用户名');
    if (!config.password) errors.push('请填写密码');
    if (!config.xkxnm) errors.push('请填写学年');
    if (config.tasks.length === 0) errors.push('请至少添加一门课程');
    if (config.tasks.some(function (task) { return !task.kch_id; })) {
        errors.push('每个课程任务都需要课程 ID');
    }

    return errors;
}

function updateCodePreviews() {
    const config = buildConfig();
    elements.codeConfigJson.textContent = JSON.stringify(config, null, 4);
    elements.codeGrabberPy.textContent = GRABBER_PYTHON_TEMPLATE;

    const errors = validateConfig();
    elements.configStatus.textContent = errors.length ? errors[0] : '配置完整，可以生成本地运行包';
    elements.btnDownloadAll.disabled = errors.length > 0;
    elements.inputBaseUrl.setAttribute(
        'aria-invalid',
        String(Boolean(elements.inputBaseUrl.value) && errors[0] === '请输入不含 /jwglxt 的完整教务系统地址')
    );
}

async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return;
    }
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied) throw new Error('Copy command failed');
}

function flashIconButton(button, iconClass) {
    const original = button.innerHTML;
    button.innerHTML = '<i class="fa-solid ' + iconClass + '"></i>';
    button.style.color = 'var(--success)';
    window.setTimeout(function () {
        button.innerHTML = original;
        button.style.color = '';
    }, 1400);
}

function downloadBlob(content, filename, contentType) {
    const blob = new Blob([content], { type: contentType + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () {
        URL.revokeObjectURL(url);
    }, 0);
}

async function generateZip() {
    const errors = validateConfig();
    if (errors.length) {
        window.alert(errors.join('\n'));
        return;
    }
    if (typeof JSZip === 'undefined') {
        window.alert('ZIP 组件加载失败，请检查网络后刷新页面。');
        return;
    }

    const original = elements.btnDownloadAll.innerHTML;
    elements.btnDownloadAll.disabled = true;
    elements.btnDownloadAll.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Building ZIP…';

    try {
        const zip = new JSZip();
        zip.file('config.json', JSON.stringify(buildConfig(), null, 4));
        zip.file('grabber.py', GRABBER_PYTHON_TEMPLATE);
        zip.file('requirements.txt', REQUIREMENTS_TEXT);
        zip.file('README.md', README_MARKDOWN_TEMPLATE);
        const archive = await zip.generateAsync({ type: 'blob' });
        downloadBlob(archive, 'zf-grabber-scrapling.zip', 'application/zip');
        elements.btnDownloadAll.innerHTML = '<i class="fa-solid fa-check"></i> Downloaded';
    } catch (error) {
        console.error('ZIP generation failed', error);
        window.alert('打包失败，请检查浏览器控制台。');
        elements.btnDownloadAll.innerHTML = original;
    } finally {
        window.setTimeout(function () {
            elements.btnDownloadAll.innerHTML = original;
            updateCodePreviews();
        }, 1200);
    }
}

document.addEventListener('DOMContentLoaded', init);
