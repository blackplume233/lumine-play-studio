use std::slice;

use windows::core::{s, PCSTR};
use windows::Win32::Graphics::Direct3D::{Fxc::D3DCompile, ID3DBlob, ID3DInclude, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST};
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Buffer, ID3D11ClassLinkage, ID3D11DepthStencilView, ID3D11Device, ID3D11DeviceContext,
    ID3D11PixelShader, ID3D11RenderTargetView, ID3D11SamplerState, ID3D11ShaderResourceView,
    ID3D11Texture2D, ID3D11VertexShader, D3D11_BIND_CONSTANT_BUFFER, D3D11_BIND_RENDER_TARGET,
    D3D11_BIND_SHADER_RESOURCE, D3D11_BOX, D3D11_BUFFER_DESC, D3D11_COMPARISON_NEVER,
    D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT, D3D11_SAMPLER_DESC, D3D11_TEXTURE_ADDRESS_CLAMP,
    D3D11_VIEWPORT,
};

use super::{new_texture, texture_desc, Rotation};

const SOURCE: &[u8] = br"
struct Raster {
    float4 position : SV_POSITION;
    float2 uv : TEXCOORD0;
};

Raster vertex(uint id : SV_VertexID) {
    Raster raster;
    raster.uv = float2((id << 1) & 2, id & 2);
    raster.position = float4(raster.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return raster;
}

Texture2D source : register(t0);
SamplerState linear_clamp : register(s0);
cbuffer Geometry : register(b0) { uint rotation; };

float4 pixel(Raster raster) : SV_TARGET {
    float2 uv = raster.uv;
    if (rotation == 1) uv = float2(uv.y, 1 - uv.x);
    if (rotation == 2) uv = 1 - uv;
    if (rotation == 3) uv = float2(1 - uv.y, uv.x);
    return source.SampleLevel(linear_clamp, uv, 0);
}
";

pub(super) struct Scaler {
    vertex: ID3D11VertexShader,
    pixel: ID3D11PixelShader,
    sampler: [Option<ID3D11SamplerState>; 1],
    geometry: [Option<ID3D11Buffer>; 1],
    rotation: Option<Rotation>,
    input: Option<Input>,
    output: Option<Output>,
}

struct Input {
    size: (u32, u32),
    texture: ID3D11Texture2D,
    view: [Option<ID3D11ShaderResourceView>; 1],
}

struct Output {
    size: (u32, u32),
    texture: ID3D11Texture2D,
    view: [Option<ID3D11RenderTargetView>; 1],
}

impl Scaler {
    pub(super) fn new(device: &ID3D11Device) -> Result<Self, String> {
        let vertex_code = compile(s!("vertex"), s!("vs_4_0"))?;
        let pixel_code = compile(s!("pixel"), s!("ps_4_0"))?;
        let mut vertex = None;
        let mut pixel = None;
        let mut sampler = None;
        let mut geometry = None;
        let sampler_desc = D3D11_SAMPLER_DESC {
            Filter: D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT,
            AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
            MaxAnisotropy: 1,
            ComparisonFunc: D3D11_COMPARISON_NEVER,
            MaxLOD: f32::MAX,
            ..Default::default()
        };
        let geometry_desc = D3D11_BUFFER_DESC {
            ByteWidth: 16,
            BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
            ..Default::default()
        };
        unsafe {
            device.CreateVertexShader(blob_bytes(&vertex_code), None::<&ID3D11ClassLinkage>, Some(&mut vertex))
                .and_then(|_| device.CreatePixelShader(blob_bytes(&pixel_code), None::<&ID3D11ClassLinkage>, Some(&mut pixel)))
                .and_then(|_| device.CreateSamplerState(&sampler_desc, Some(&mut sampler)))
                .and_then(|_| device.CreateBuffer(&geometry_desc, None, Some(&mut geometry)))
        }.map_err(|e| format!("Create D3D11 scaling pipeline: {e}"))?;
        Ok(Self {
            vertex: vertex.ok_or("D3D11 returned no vertex shader")?,
            pixel: pixel.ok_or("D3D11 returned no pixel shader")?,
            sampler: [Some(sampler.ok_or("D3D11 returned no sampler")?)],
            geometry: [Some(geometry.ok_or("D3D11 returned no geometry buffer")?)],
            rotation: None, input: None, output: None,
        })
    }

    pub(super) fn draw(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        texture: &ID3D11Texture2D,
        region: &D3D11_BOX,
        rotation: Rotation,
        size: (u32, u32),
    ) -> Result<&ID3D11Texture2D, String> {
        let input_size = (region.right - region.left, region.bottom - region.top);
        if !matches!(&self.input, Some(input) if input.size == input_size) {
            let mut desc = texture_desc(input_size);
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE.0 as u32;
            let texture = new_texture(device, &desc)?;
            let mut view = None;
            unsafe { device.CreateShaderResourceView(&texture, None, Some(&mut view)) }
                .map_err(|e| format!("Create D3D11 scaling input view: {e}"))?;
            self.input = Some(Input { size: input_size, texture, view: [view] });
        }
        if !matches!(&self.output, Some(output) if output.size == size) {
            let mut desc = texture_desc(size);
            desc.BindFlags = D3D11_BIND_RENDER_TARGET.0 as u32;
            let texture = new_texture(device, &desc)?;
            let mut view = None;
            unsafe { device.CreateRenderTargetView(&texture, None, Some(&mut view)) }
                .map_err(|e| format!("Create D3D11 scaling output view: {e}"))?;
            self.output = Some(Output { size, texture, view: [view] });
        }
        let input = self.input.as_ref().unwrap();
        let output = self.output.as_ref().unwrap();
        let viewport = D3D11_VIEWPORT { Width: size.0 as f32, Height: size.1 as f32, MaxDepth: 1.0, ..Default::default() };
        unsafe {
            // Capture surfaces need not be shader-readable. Copying just the crop also makes
            // clamp-to-edge prevent interpolation with pixels outside the authorized rectangle.
            context.CopySubresourceRegion(&input.texture, 0, 0, 0, 0, texture, 0, Some(region));
            if self.rotation != Some(rotation) {
                let geometry = [rotation as u32, 0, 0, 0];
                context.UpdateSubresource(self.geometry[0].as_ref().unwrap(), 0, None, geometry.as_ptr().cast(), 0, 0);
                self.rotation = Some(rotation);
            }
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&self.vertex, None);
            context.PSSetShader(&self.pixel, None);
            context.PSSetShaderResources(0, Some(&input.view));
            context.PSSetSamplers(0, Some(&self.sampler));
            context.PSSetConstantBuffers(0, Some(&self.geometry));
            context.RSSetViewports(Some(&[viewport]));
            context.OMSetRenderTargets(Some(&output.view), None::<&ID3D11DepthStencilView>);
            context.Draw(3, 0);
            context.OMSetRenderTargets(None, None::<&ID3D11DepthStencilView>);
            context.PSSetShaderResources(0, Some(&[None]));
        }
        Ok(&output.texture)
    }
}

fn compile(entry: PCSTR, target: PCSTR) -> Result<ID3DBlob, String> {
    let mut code = None;
    let mut message = None;
    unsafe {
        D3DCompile(SOURCE.as_ptr().cast(), SOURCE.len(), s!("lumine-capture"), None,
            None::<&ID3DInclude>, entry, target, 0, 0, &mut code, Some(&mut message))
    }.map_err(|error| {
        let detail = message.as_ref().map_or(&[][..], blob_bytes);
        format!("Compile D3D11 scale shader: {error} {}", String::from_utf8_lossy(detail).trim_end_matches('\0'))
    })?;
    code.ok_or_else(|| "D3DCompiler returned no shader bytecode".into())
}

fn blob_bytes(blob: &ID3DBlob) -> &[u8] {
    unsafe { slice::from_raw_parts(blob.GetBufferPointer().cast(), blob.GetBufferSize()) }
}
