FROM node:18-alpine

WORKDIR /app

# 安装基础工具
RUN apk add --no-cache curl git bash

# 复制 package.json
COPY package*.json ./

# 安装依赖
RUN npm install --production

# 安装 ngrok（用于 webhook 内网穿透）
RUN npm install -g ngrok

# 复制应用代码
COPY . .

# 暴露端口
EXPOSE 3000 4040

# 启动应用
CMD ["npm", "start"]
