# 智能捷聘本地测试材料

按[安装和使用说明](../README.md)启动独立环境。需要一组可对照的材料时，从[九组职业案例](role-cases.json)里选同一编号的简历和作品。只想验证简历直投时，使用一份简历即可。这里的案例供本地测试，和评审站的三组账号分开。

- [简历与两版作品](first-user/README.md)用于核对更新作品后旧投递仍保留原版。
- [后端岗位](software-backend-job.md)和 [Python 简历](student-resume.txt)可用于逐项核对岗位要求。
- [接口项目](evidence-api.zip)和[补充检索案例](evidence-function-call.zip)用于检查材料引用。

维护样例时可在项目根目录运行 `backend/.venv/Scripts/python.exe demo/build_role_packs.py`。它只整理本地样例。使用外部模型分析材料会产生费用，开始前请检查授权和预算。
