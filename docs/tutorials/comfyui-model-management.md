# ComfyUI 模型管理教程

这篇教程说明如何在共享服务器上为 ComfyUI 安装和删除模型，以及原生
ComfyUI 网页中的下载按钮到底做什么。

## 先说结论

当前有两条不同的路径：

1. Hub 的 ComfyUI 页面管理服务器模型。这是共享服务器上推荐的路径，
   下载和删除都经过 API key 权限检查。
2. 原生 ComfyUI 网页的 **Missing Models → Download**。它会打开模型来源
   URL，让浏览器（或 ComfyUI Desktop）下载；远程访问时通常下载到你的
   本地电脑，不会写入服务器模型目录。原生网页没有共享模型库的通用删除
   按钮。

ComfyUI Manager 主要用于自定义节点和扩展管理，不等同于服务器模型库
管理。

## 从 Hub 下载模型到服务器

1. 打开 Hub 的用户页面，进入 **ComfyUI**。
2. 在 **Shared model storage** 面板中确认自己的 API key 已有
   `comfyui.models.manage` 权限。
3. 选择模型类别。常见类别包括：

   - `checkpoints`
   - `diffusion_models`
   - `text_encoders`
   - `vae`
   - `loras`
   - `controlnet`

   这些是常见示例，不是固定白名单。自定义节点提供的新类别也可以使用；
   类别必须是模型根目录下的单层目录名，文件名可以包含安全的子目录。

4. 在 **Filename** 中填写 ComfyUI 节点期望的文件名。可以包含类别目录
   下的子目录，例如 `sdxl/my_model.safetensors`。
5. 在 **URL** 中填写模型的 HTTPS 下载地址，然后点击 **Download**。下载
   会在页面下方显示独立的任务状态、已下载字节数和进度条；可以马上提交
   其他文件，最多同时运行 5 个下载任务，排队中的任务会显示为 queued。
   下载完成后，进度任务会自动消失，文件转而出现在共享模型库存中。
6. 回到原生 ComfyUI，刷新节点定义或重新打开工作流。

如果从 Hugging Face 复制的是文件页面链接（路径中有 `/blob/`），Hub 会
自动转换成 `/resolve/` 直链。其他站点仍然必须提供直接返回模型文件的地址；
网页 HTML、Git LFS pointer 或登录页面会被拒绝，不会留下一个伪装成模型
文件的短文件。

Hub 当前允许的主要来源包括 Hugging Face、CivitAI、GitHub 和
`raw.githubusercontent.com`。下载过程先写入临时文件，完成后再原子移动到
模型目录，因此中断下载不会留下一个看似完整的模型文件。路径校验只负责
阻止目录逃逸和符号链接；自定义节点可以使用自己的文件扩展名。

模型目录是共享的：一个用户下载的模型会对其他用户可见，但不会改变用户
各自的工作流、队列历史或 API key 数据。

## 删除模型

在同一个模型列表中点击模型右侧的 **Delete**，确认后即可删除。删除的是
共享服务器上的文件，所有用户都会失去对它的访问；需要时可以再下载。

不要删除当前工作流仍在使用的核心模型。删除前先确认：

- 没有正在运行或排队的工作流依赖该文件；
- 文件名和类别确实是要删除的目标；
- 其他用户不再需要它。

管理员可以在 **API key settings** 中关闭某一把 key 的
`comfyui.models.manage` 开关。关闭后该 key 仍可运行允许的工作流，但不能
列出、下载或删除共享模型。

## 原生 ComfyUI 网页里的 Download 按钮

当工作流引用了缺失模型时，ComfyUI 原生网页会显示 **Download** 或
**Download all**。这个按钮的行为是：

- 在普通浏览器中打开来源 URL，或触发浏览器下载；
- 在 ComfyUI Desktop 中交给 Desktop 的下载器；
- 不使用 Hub 的 API key；
- 不调用 Hub 的服务器模型下载接口；
- 不保证文件会出现在远程服务器的模型目录。

因此，通过公网或远程 SSH 打开的原生网页，不要把这个按钮当成“安装到
服务器”的功能。要让模型在共享服务器上可用，请回到 Hub 的
**Shared model storage** 面板下载。

## 常见问题

### 模型已经下载，但节点仍然提示缺失

确认类别和文件名完全匹配节点输入，然后在原生 ComfyUI 中刷新页面或
重新打开工作流。某些节点要求特定的子目录，不能只把文件放在任意类别
根目录。

### 看不到 Shared model storage

该面板只会对 `comfyui.models.manage` 为真的 API key 显示。请让管理员在
**API key settings** 中打开权限，然后刷新用户页面。

### 下载时报来源或路径错误

确认 URL 使用 HTTPS，并来自允许的模型站点；确认类别和文件名没有绝对路径、
`..`、空路径段或符号链接。不要把网页地址或需要登录的 HTML 页面伪装成模型文件。

### 页面提示 Ops Agent unavailable

这表示 Hub 暂时无法连接服务器上的模型操作服务。不要直接在公网暴露
ComfyUI 或 Ops Agent；先让管理员检查服务器状态和私有连接，再重试。
