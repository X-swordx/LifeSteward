# 官方 ES 基础镜像；版本必须与 elasticsearch-analysis-ik 完全一致
FROM elasticsearch:8.17.0

# 安装 IK 中文分词插件。
# Docker build 阶段需要访问 release.infinilabs.com；网络不可用时改用
# 官方镜像启动，应用会检测插件缺失并回退 standard analyzer。
# 下载失败时不阻断构建：应用启动时会检测插件缺失并回退 standard analyzer。
RUN elasticsearch-plugin install --batch \
    https://release.infinilabs.com/analysis-ik/stable/elasticsearch-analysis-ik-8.17.0.zip \
    || echo "警告：IK 中文分词插件安装失败，将回退到 standard analyzer"
